import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { CheckpointError } from "../engine/errors.ts";
import { writeFileAtomic } from "../engine/fs-util.ts";

/**
 * processing  - a Redline run was started (or resumed after a crash) and has not finished.
 * completed   - the run finished; this workflow run attempt is never investigated again.
 * skipped     - it can never be investigated (no failed job, logs expired); never retried.
 * failed      - the Redline run failed; it is resumed on later polls until `failures` reaches the limit.
 */
export type LedgerStatus = "processing" | "completed" | "skipped" | "failed";

export type LedgerEntry = {
  runId: number;
  attempt: number;
  redlineRunId: string;
  status: LedgerStatus;
  firstSeenAt: string;
  updatedAt: string;
  failures: number;
  outcome?: string;
  reason?: string;
};

type LedgerFile = { version: 1; repository: string; entries: Record<string, LedgerEntry> };

export const DEFAULT_MAX_FAILURES = 3;
const STATUSES: readonly LedgerStatus[] = ["processing", "completed", "skipped", "failed"];

export function ledgerKey(runId: number, attempt: number): string {
  return `${runId}#${attempt}`;
}

/** `gh-<repo>-<runId>-a<attempt>-<hash>`: the same workflow run attempt always maps to the same Redline run directory. */
export function redlineRunIdFor(repository: string, runId: number, attempt: number): string {
  const [, repo = "repo"] = repository.split("/");
  const normalized = repo.replace(/[^A-Za-z0-9-]/g, "-");
  let start = 0;
  let end = normalized.length;
  while (normalized[start] === "-") start += 1;
  while (end > start && normalized[end - 1] === "-") end -= 1;
  const slug = normalized.slice(start, end).slice(0, 24) || "repo";
  const hash = createHash("sha256").update(repository.toLowerCase()).digest("hex").slice(0, 6);
  return `gh-${slug}-${runId}-a${attempt}-${hash}`;
}

export function stateDirectory(runsDir: string): string {
  return join(runsDir, "_state", "github");
}

export function ledgerPath(runsDir: string, repository: string): string {
  return join(stateDirectory(runsDir), `${repository.toLowerCase().replace("/", "__")}.ledger.json`);
}

/**
 * The durable record of which workflow run attempts Redline has seen. It is a small JSON file replaced atomically on every
 * change (temp file, fsync, rename), like the workflow checkpoints, so a kill never leaves it half-written. A file that
 * cannot be trusted stops the watcher rather than risking a second investigation of the same failure.
 */
export class GitHubLedger {
  readonly path: string;
  readonly #repository: string;
  readonly #entries: Map<string, LedgerEntry>;
  readonly #now: () => Date;

  private constructor(path: string, repository: string, entries: Map<string, LedgerEntry>, now: () => Date) {
    this.path = path;
    this.#repository = repository;
    this.#entries = entries;
    this.#now = now;
  }

  static open(path: string, repository: string, now: () => Date = () => new Date()): GitHubLedger {
    mkdirSync(dirname(path), { recursive: true });
    const entries = new Map<string, LedgerEntry>();
    if (existsSync(path)) {
      let parsed: LedgerFile;
      try {
        parsed = JSON.parse(readFileSync(path, "utf8")) as LedgerFile;
      } catch (error) {
        throw new CheckpointError("CHECKPOINT_CORRUPT", `${path} is not valid JSON (${(error as Error).message}); refusing to guess which runs were already investigated`);
      }
      if (parsed?.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null || parsed.repository?.toLowerCase() !== repository.toLowerCase()) {
        throw new CheckpointError("CHECKPOINT_CORRUPT", `${path} is not a Redline ledger for ${repository}`);
      }
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (!STATUSES.includes(entry?.status) || key !== ledgerKey(entry.runId, entry.attempt) || typeof entry.redlineRunId !== "string") {
          throw new CheckpointError("CHECKPOINT_CORRUPT", `${path} has an invalid entry "${key}"`);
        }
        entries.set(key, entry);
      }
    }
    return new GitHubLedger(path, repository, entries, now);
  }

  get(runId: number, attempt: number): LedgerEntry | undefined {
    return this.#entries.get(ledgerKey(runId, attempt));
  }

  get size(): number {
    return this.#entries.size;
  }

  all(): LedgerEntry[] {
    return [...this.#entries.values()];
  }

  /** Whether a run attempt still needs work: unseen, interrupted while processing, or failed fewer than `maxFailures` times. */
  needsWork(runId: number, attempt: number, maxFailures = DEFAULT_MAX_FAILURES): boolean {
    const entry = this.get(runId, attempt);
    if (entry === undefined) return true;
    if (entry.status === "completed" || entry.status === "skipped") return false;
    return entry.status === "processing" || entry.failures < maxFailures;
  }

  /** Records that this attempt is being processed. Written before any work starts, so a crash leaves a trace to resume from. */
  begin(runId: number, attempt: number): LedgerEntry {
    const existing = this.get(runId, attempt);
    const stamp = this.#now().toISOString();
    return this.#save({
      runId,
      attempt,
      redlineRunId: redlineRunIdFor(this.#repository, runId, attempt),
      status: "processing",
      firstSeenAt: existing?.firstSeenAt ?? stamp,
      updatedAt: stamp,
      failures: existing?.failures ?? 0
    });
  }

  complete(runId: number, attempt: number, outcome: string): LedgerEntry {
    return this.#update(runId, attempt, { status: "completed", outcome });
  }

  skip(runId: number, attempt: number, reason: string): LedgerEntry {
    return this.#update(runId, attempt, { status: "skipped", reason });
  }

  fail(runId: number, attempt: number, reason: string): LedgerEntry {
    const entry = this.#require(runId, attempt);
    return this.#update(runId, attempt, { status: "failed", reason, failures: entry.failures + 1 });
  }

  #require(runId: number, attempt: number): LedgerEntry {
    const entry = this.get(runId, attempt);
    if (entry === undefined) throw new Error(`ledger has no entry for run ${runId} attempt ${attempt}; begin() must come first`);
    return entry;
  }

  #update(runId: number, attempt: number, change: Partial<LedgerEntry>): LedgerEntry {
    return this.#save({ ...this.#require(runId, attempt), ...change, updatedAt: this.#now().toISOString() });
  }

  #save(entry: LedgerEntry): LedgerEntry {
    this.#entries.set(ledgerKey(entry.runId, entry.attempt), entry);
    const file: LedgerFile = { version: 1, repository: this.#repository, entries: Object.fromEntries(this.#entries) };
    writeFileAtomic(this.path, JSON.stringify(file, null, 1));
    return entry;
  }
}
