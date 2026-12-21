import { join } from "node:path";
import { describeError, uninvestigableCode } from "../engine/errors.ts";
import type { InvestigatorProgress } from "../engine/investigator/investigator.ts";
import type { InvestigatorSettings } from "../engine/investigator/model.ts";
import { ExecutionLog } from "../engine/log.ts";
import { runOrResume } from "../engine/run.ts";
import type { StageHooks } from "../engine/workflow.ts";
import type { SonarContext } from "../sonar/intel.ts";
import { GitHubApiError, type GitHubClient } from "./client.ts";
import { getRun, listFailedRuns, type FailedRunCandidate } from "./discover.ts";
import { DEFAULT_MAX_FAILURES, GitHubLedger, ledgerKey, ledgerPath, stateDirectory } from "./ledger.ts";
import { acquireLock } from "./lock.ts";

export const DEFAULT_LOOKBACK_HOURS = 24;
export const DEFAULT_MAX_RUNS_PER_POLL = 5;
export const DEFAULT_POLL_INTERVAL_SECONDS = 300;
/** A primary rate limit can reset up to an hour away; waiting longer than this means something else is wrong. */
const MAX_RATE_LIMIT_PAUSE_MS = 65 * 60_000;

export type WatcherOptions = {
  repository: string;
  runsDir: string;
  client: GitHubClient;
  investigator: InvestigatorSettings;
  /** Read-only SonarQube access, passed to every investigation. Without it a report says SonarQube was not configured. */
  sonar?: SonarContext;
  lookbackHours?: number;
  maxRunsPerPoll?: number;
  maxFailures?: number;
  maxPages?: number;
  hooks?: StageHooks;
  now?: () => Date;
  /** One human-readable line per notable event, for the terminal. */
  onProgress?: (message: string) => void;
  onInvestigatorProgress?: InvestigatorProgress;
  /** Stops the loop between polls and between runs. A run already in flight finishes: its checkpoints make stopping it safe anyway. */
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export type RunResultKind = "completed" | "skipped" | "failed";

export type ProcessedRun = {
  runId: number;
  attempt: number;
  redlineRunId: string;
  result: RunResultKind;
  detail: string;
  reportPath?: string;
};

export type PollSummary = {
  listed: number;
  alreadyHandled: number;
  resumed: number;
  processed: ProcessedRun[];
  /** New failures beyond `maxRunsPerPoll`, left for the next poll. */
  deferred: number;
  truncated: boolean;
  malformed: number;
  notes: string[];
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
}

/**
 * Watches one repository, read-only. Each poll lists recent failed workflow runs, skips every `(run, attempt)` the ledger already
 * handled, and hands each new one to the Omega workflow, which fetches its details, investigates, plans, verifies and reports
 * with durable checkpoints. The watcher itself holds no state that a crash could lose: the ledger and the per-run checkpoints
 * are files, and a run interrupted by a crash is resumed first on the next poll.
 */
export class GitHubWatcher {
  readonly ledger: GitHubLedger;
  readonly log: ExecutionLog;
  readonly #options: WatcherOptions;
  readonly #release: () => void;
  readonly #client: GitHubClient;

  private constructor(options: WatcherOptions, ledger: GitHubLedger, log: ExecutionLog, release: () => void) {
    this.#options = options;
    this.ledger = ledger;
    this.log = log;
    this.#release = release;
    this.#client = options.client;
  }

  /** Takes the repository lock and opens the ledger. Throws if another watcher holds the lock or the ledger is corrupt. */
  static open(options: WatcherOptions): GitHubWatcher {
    const base = join(stateDirectory(options.runsDir), options.repository.toLowerCase().replace("/", "__"));
    const release = acquireLock(`${base}.lock`);
    try {
      const ledger = GitHubLedger.open(ledgerPath(options.runsDir, options.repository), options.repository, options.now);
      const log = new ExecutionLog(`${base}.watch.log.jsonl`, `watch-${options.repository.replace("/", "-")}`);
      return new GitHubWatcher(options, ledger, log, release);
    } catch (error) {
      release();
      throw error;
    }
  }

  close(): void {
    this.#release();
  }

  #say(message: string): void {
    this.#options.onProgress?.(`${(this.#options.now?.() ?? new Date()).toISOString()} ${message}`);
  }

  #audit(event: string, data?: Record<string, unknown>): void {
    this.log.write(event, data);
  }

  async #process(candidate: FailedRunCandidate): Promise<ProcessedRun> {
    const { repository, runsDir } = this.#options;
    const previous = this.ledger.get(candidate.runId, candidate.attempt);
    const entry = this.ledger.begin(candidate.runId, candidate.attempt);
    const base = { runId: candidate.runId, attempt: candidate.attempt, redlineRunId: entry.redlineRunId };
    const resumed = previous !== undefined;
    this.#audit("run.started", { ...base, workflow: candidate.workflowName, resumed, previousStatus: previous?.status ?? null });
    this.#say(`${resumed ? "resuming" : "investigating"} workflow run ${candidate.runId} attempt ${candidate.attempt} as ${entry.redlineRunId}`);

    const done = (result: RunResultKind, detail: string, reportPath?: string): ProcessedRun => ({ ...base, result, detail, ...(reportPath ? { reportPath } : {}) });
    try {
      const result = await runOrResume({
        runId: entry.redlineRunId,
        runsDir,
        github: { repository, runId: candidate.runId, attempt: candidate.attempt },
        githubClient: this.#client,
        investigator: this.#options.investigator,
        ...(this.#options.sonar ? { sonar: this.#options.sonar } : {}),
        ...(this.#options.onInvestigatorProgress ? { onInvestigatorProgress: this.#options.onInvestigatorProgress } : {}),
        ...(this.#options.hooks ? { hooks: this.#options.hooks } : {}),
        ...(this.#options.now ? { now: this.#options.now } : {})
      });
      if (result.status === "succeeded") {
        const outcome = result.report?.outcome ?? "unknown";
        this.ledger.complete(candidate.runId, candidate.attempt, outcome);
        this.#audit("run.completed", { ...base, outcome, mode: result.mode, report: result.report?.markdownPath ?? null });
        this.#say(`run ${candidate.runId} attempt ${candidate.attempt}: ${outcome}${result.report ? ` (${result.report.markdownPath})` : ""}`);
        return done("completed", outcome, result.report?.markdownPath);
      }
      const message = result.error ?? `workflow ended ${result.status}`;
      const permanent = uninvestigableCode(message);
      if (permanent !== undefined) {
        this.ledger.skip(candidate.runId, candidate.attempt, message);
        this.#audit("run.skipped", { ...base, code: permanent, reason: message });
        this.#say(`run ${candidate.runId} attempt ${candidate.attempt} skipped: ${message}`);
        return done("skipped", message);
      }
      return this.#failed(candidate, base, message);
    } catch (error) {
      // A state error (for example a corrupt checkpoint) is recorded like any other failure so one bad run cannot stop the others.
      const { message, code } = describeError(error);
      return this.#failed(candidate, base, `${code ?? "error"}: ${message}`);
    }
  }

  #failed(candidate: FailedRunCandidate, base: { redlineRunId: string; runId: number; attempt: number }, message: string): ProcessedRun {
    const entry = this.ledger.fail(candidate.runId, candidate.attempt, message);
    const limit = this.#options.maxFailures ?? DEFAULT_MAX_FAILURES;
    this.#audit("run.failed", { ...base, failures: entry.failures, willRetry: entry.failures < limit, reason: message });
    this.#say(`run ${candidate.runId} attempt ${candidate.attempt} failed (${entry.failures}/${limit}): ${message}`);
    return { ...base, result: "failed", detail: message };
  }

  /** Runs interrupted by a crash, or failed earlier, that the listing no longer shows (it only looks back so far). */
  #resumable(listedKeys: ReadonlySet<string>): FailedRunCandidate[] {
    const maxFailures = this.#options.maxFailures ?? DEFAULT_MAX_FAILURES;
    return this.ledger
      .all()
      .filter((entry) => !listedKeys.has(ledgerKey(entry.runId, entry.attempt)) && this.ledger.needsWork(entry.runId, entry.attempt, maxFailures))
      .map((entry) => ({ runId: entry.runId, attempt: entry.attempt, createdAt: entry.firstSeenAt, workflowName: "(from ledger)", event: null, url: "" }));
  }

  async #handle(listing: { runs: FailedRunCandidate[]; truncated: boolean; malformed: number }, notes: string[]): Promise<PollSummary> {
    const maxFailures = this.#options.maxFailures ?? DEFAULT_MAX_FAILURES;
    const limit = this.#options.maxRunsPerPoll ?? DEFAULT_MAX_RUNS_PER_POLL;
    // New runs appearing between two pages can show the same run on both; each (run, attempt) counts once.
    const runs = [...new Map(listing.runs.map((run) => [ledgerKey(run.runId, run.attempt), run])).values()];
    const listedKeys = new Set(runs.map((run) => ledgerKey(run.runId, run.attempt)));
    const fresh = runs.filter((run) => this.ledger.needsWork(run.runId, run.attempt, maxFailures));
    const resumable = this.#resumable(listedKeys);
    const todo = [...resumable, ...fresh];
    const batch = todo.slice(0, limit);
    const summary: PollSummary = {
      listed: runs.length,
      alreadyHandled: runs.length - fresh.length,
      resumed: resumable.length,
      processed: [],
      deferred: todo.length - batch.length,
      truncated: listing.truncated,
      malformed: listing.malformed,
      notes
    };
    this.#audit("poll.listed", {
      listed: summary.listed,
      alreadyHandled: summary.alreadyHandled,
      resumable: resumable.length,
      toInvestigate: batch.length,
      deferred: summary.deferred,
      truncated: summary.truncated,
      malformed: summary.malformed
    });
    this.#say(
      `poll: ${summary.listed} failed run(s) listed, ${summary.alreadyHandled} already handled, ${resumable.length} to resume, ${batch.length} to process now` +
        `${summary.deferred > 0 ? `, ${summary.deferred} deferred to the next poll` : ""}${summary.truncated ? " (more pages exist than were read)" : ""}`
    );
    for (const candidate of batch) {
      if (this.#options.signal?.aborted) break;
      summary.processed.push(await this.#process(candidate));
    }
    this.#audit("poll.completed", {
      processed: summary.processed.length,
      completed: summary.processed.filter((run) => run.result === "completed").length,
      skipped: summary.processed.filter((run) => run.result === "skipped").length,
      failed: summary.processed.filter((run) => run.result === "failed").length
    });
    return summary;
  }

  /** One poll of the repository's recent failed runs. */
  async pollOnce(): Promise<PollSummary> {
    const hours = this.#options.lookbackHours ?? DEFAULT_LOOKBACK_HOURS;
    const since = new Date((this.#options.now?.() ?? new Date()).getTime() - hours * 3_600_000);
    this.#audit("poll.started", { lookbackHours: hours, since: since.toISOString() });
    const client = this.#client.scoped({ observer: (event) => this.#audit("github.request", { ...event }) });
    const listing = await listFailedRuns(client, this.#options.repository, {
      since,
      ...(this.#options.maxPages === undefined ? {} : { maxPages: this.#options.maxPages })
    });
    return this.#handle(listing, []);
  }

  /** Investigates one named workflow run (its newest attempt), if it has finished and failed. */
  async pollRun(runId: number): Promise<PollSummary> {
    const client = this.#client.scoped({ observer: (event) => this.#audit("github.request", { ...event }) });
    this.#audit("poll.started", { runId });
    const run = await getRun(client, this.#options.repository, runId);
    if (run.status !== "completed" || run.conclusion !== "failure") {
      const note = `run ${runId} is ${run.status}${run.conclusion === null ? "" : `/${run.conclusion}`}, not a finished failure; nothing to investigate`;
      this.#audit("poll.completed", { runId, note });
      this.#say(note);
      return { listed: 1, alreadyHandled: 0, resumed: 0, processed: [], deferred: 0, truncated: false, malformed: 0, notes: [note] };
    }
    return this.#handle({ runs: [run.candidate], truncated: false, malformed: 0 }, []);
  }

  /**
   * Polls until `signal` aborts. A transient GitHub problem (outage, timeout, rate limit) is logged and retried on the next poll;
   * a configuration problem (bad token, missing repository or permission) stops the watcher, because waiting cannot fix it.
   */
  async watch(intervalMs: number): Promise<void> {
    const sleep = this.#options.sleep ?? defaultSleep;
    const signal = this.#options.signal;
    const stopped = (): boolean => signal?.aborted === true;
    this.#audit("watch.started", { repository: this.#options.repository, intervalMs, resumableAtStart: this.ledger.all().filter((entry) => entry.status === "processing").length });
    while (!stopped()) {
      let pauseMs = intervalMs;
      try {
        await this.pollOnce();
      } catch (error) {
        if (!(error instanceof GitHubApiError) || !error.retryable || stopped()) throw error;
        if (error.code === "GITHUB_RATE_LIMITED" && error.resetAt !== null) {
          const untilReset = error.resetAt.getTime() - (this.#options.now?.() ?? new Date()).getTime() + 1_000;
          pauseMs = Math.min(Math.max(intervalMs, untilReset), MAX_RATE_LIMIT_PAUSE_MS);
        }
        this.#audit("poll.failed", { code: error.code, message: error.message, retryInMs: pauseMs });
        this.#say(`poll failed (${error.code}): ${error.message}; trying again in ${Math.round(pauseMs / 1000)} s`);
      }
      if (stopped()) break;
      await sleep(pauseMs, signal);
    }
    this.#audit("watch.stopped", {});
  }
}
