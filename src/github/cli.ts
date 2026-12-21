import { ConfigurationError, describeError } from "../engine/errors.ts";
import type { InvestigatorProgress } from "../engine/investigator/investigator.ts";
import type { InvestigatorSettings } from "../engine/investigator/model.ts";
import type { StageHooks } from "../engine/workflow.ts";
import { resolveSonarConfig } from "../sonar/config.ts";
import { resolveGitHubConfig } from "./config.ts";
import {
  DEFAULT_LOOKBACK_HOURS,
  DEFAULT_MAX_RUNS_PER_POLL,
  DEFAULT_POLL_INTERVAL_SECONDS,
  GitHubWatcher,
  type PollSummary
} from "./watcher.ts";

export type GitHubCliValues = {
  watch?: boolean | undefined;
  "github-run"?: string | undefined;
  "poll-interval-seconds"?: string | undefined;
  "lookback-hours"?: string | undefined;
  "max-runs-per-poll"?: string | undefined;
};

export type GitHubCliOptions = {
  values: GitHubCliValues;
  runsDir: string;
  investigator: InvestigatorSettings;
  hooks?: StageHooks | undefined;
  onInvestigatorProgress: InvestigatorProgress;
  env?: Record<string, string | undefined>;
  print?: (line: string) => void;
};

export const POLL_INTERVAL_ENV = "REDLINE_GITHUB_POLL_INTERVAL_SECONDS";
export const LOOKBACK_ENV = "REDLINE_GITHUB_LOOKBACK_HOURS";
export const MAX_RUNS_ENV = "REDLINE_GITHUB_MAX_RUNS_PER_POLL";

function whole(flag: string | undefined, env: string | undefined, name: string, fallback: number, min: number, max: number): number {
  const raw = (flag ?? env)?.trim();
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new ConfigurationError(`${name} must be a whole number between ${min} and ${max}`);
  return value;
}

/** Summarises a poll for the terminal; failed runs make the exit code non-zero, so a scheduler or the user notices. */
function summarize(summary: PollSummary): { line: string; failed: number } {
  const count = (kind: string): number => summary.processed.filter((run) => run.result === kind).length;
  const failed = count("failed");
  return {
    failed,
    line: `summary: ${count("completed")} completed, ${count("skipped")} skipped, ${failed} failed; ${summary.alreadyHandled} already handled; ${summary.deferred} deferred`
  };
}

/**
 * GitHub mode of the CLI: investigate new failed workflow runs of GITHUB_REPOSITORY, once or (with --watch) continuously.
 * Returns the process exit code: 0 when nothing went wrong, 3 when an investigation failed (re-run to resume it).
 */
export async function runGitHubMode(options: GitHubCliOptions): Promise<number> {
  const { values } = options;
  const env = options.env ?? process.env;
  const print = options.print ?? ((line: string) => console.log(line));
  const { client, repository } = resolveGitHubConfig(env);
  const sonar = resolveSonarConfig(env);

  const pollSeconds = whole(values["poll-interval-seconds"], env[POLL_INTERVAL_ENV], "the poll interval (seconds)", DEFAULT_POLL_INTERVAL_SECONDS, 10, 3_600);
  const lookbackHours = whole(values["lookback-hours"], env[LOOKBACK_ENV], "the lookback (hours)", DEFAULT_LOOKBACK_HOURS, 1, 168);
  const maxRunsPerPoll = whole(values["max-runs-per-poll"], env[MAX_RUNS_ENV], "the maximum runs per poll", DEFAULT_MAX_RUNS_PER_POLL, 1, 50);
  const singleRun = values["github-run"] === undefined ? undefined : whole(values["github-run"], undefined, "--github-run", 0, 1, Number.MAX_SAFE_INTEGER);

  const controller = new AbortController();
  const watcher = GitHubWatcher.open({
    repository,
    runsDir: options.runsDir,
    client,
    investigator: options.investigator,
    ...(sonar ? { sonar } : {}),
    lookbackHours,
    maxRunsPerPoll,
    signal: controller.signal,
    onProgress: (message) => print(`[watch] ${message}`),
    onInvestigatorProgress: options.onInvestigatorProgress,
    ...(options.hooks ? { hooks: options.hooks } : {})
  });

  let interrupts = 0;
  const onSignal = (): void => {
    interrupts += 1;
    if (interrupts === 1) {
      print("[watch] stopping after the current step; press Ctrl+C again to exit now (all state is crash-safe, re-run to resume)");
      controller.abort();
    } else {
      watcher.close();
      process.exit(130);
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    print(`repository: ${repository}`);
    print(`ledger:     ${watcher.ledger.path} (${watcher.ledger.size} run attempt(s) recorded)`);
    print(`log:        ${watcher.log.path}`);
    print(`model:      ${options.investigator.model.label}${options.investigator.model.kind === "scripted" ? " (recorded replies, not a live model)" : ""}`);
    print(sonar ? `sonarqube:  project ${sonar.projectKey} on ${sonar.client.host} (read-only)` : "sonarqube:  not configured (set SONAR_TOKEN and SONAR_PROJECT_KEY); reports will say so");
    if (values.watch === true) {
      print(`watching every ${pollSeconds} s, looking back ${lookbackHours} h, at most ${maxRunsPerPoll} new run(s) per poll; Ctrl+C to stop`);
      await watcher.watch(pollSeconds * 1000);
      return 0;
    }
    const summary = singleRun === undefined ? await watcher.pollOnce() : await watcher.pollRun(singleRun);
    const { line, failed } = summarize(summary);
    print(line);
    if (summary.processed.length > 0) print(`reports under: ${options.runsDir}`);
    return failed > 0 ? 3 : 0;
  } catch (error) {
    const { message, code } = describeError(error);
    watcher.log.write("watch.error", { code, message });
    throw error;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    watcher.close();
  }
}
