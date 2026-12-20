import { StageError, githubStageError } from "../engine/errors.ts";
import type { ChangedFilesSource, FailedCiRun, PullRequestInfo } from "../engine/types.ts";
import { GitHubApiError, type GitHubClient } from "./client.ts";

export type GitHubRunRef = { repository: string; runId: number; attempt: number };

export type IngestOptions = {
  now?: () => Date;
  /** Receives audit events. They carry no token, no log text and no signed URL. */
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** The whole ingestion (every request and retry together) is abandoned after this long. */
  deadlineMs?: number;
};

export const LOG_KEEP_LINES = 1_000;
export const LOG_MAX_BYTES = 25 * 1024 * 1024;
const LOG_LINE_CHARS = 1_000;
const MAX_JOB_PAGES = 3;
const MAX_FILE_PAGES = 3;
const MAX_CHANGED_FILES = 300;
const MAX_OTHER_JOBS = 20;
export const DEFAULT_INGEST_DEADLINE_MS = 120_000;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);
const integer = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) ? value : undefined);
const webUrl = (value: unknown): string | undefined => {
  const candidate = text(value);
  if (candidate === undefined) return undefined;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" || url.protocol === "http:" ? candidate : undefined;
  } catch {
    return undefined;
  }
};

function bad(message: string): GitHubApiError {
  return new GitHubApiError("GITHUB_BAD_RESPONSE", message, { retryable: true });
}

function arrayField(body: unknown, key: string): unknown[] {
  const value = isObject(body) ? body[key] : undefined;
  if (!Array.isArray(value)) throw bad(`GitHub's response has no "${key}" list`);
  return value;
}

// GitHub prefixes every job log line with an ISO timestamp; it is noise for the model and breaks verbatim quoting.
const LOG_TIMESTAMP = /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;

export function normalizeLogLine(line: string): string {
  const stripped = line.replace(LOG_TIMESTAMP, "");
  return stripped.length > LOG_LINE_CHARS ? `${stripped.slice(0, LOG_LINE_CHARS - 1)}…` : stripped;
}

/** Missing or deleted extra data (a PR, a file list) is tolerated; auth, rate-limit and outage errors are not hidden. */
async function optionally<T>(log: NonNullable<IngestOptions["log"]>, what: string, work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof GitHubApiError && (error.code === "GITHUB_NOT_FOUND" || error.code === "GITHUB_GONE" || error.code === "GITHUB_REQUEST_REJECTED")) {
      log("github.data_missing", { what, code: error.code, status: error.status });
      return undefined;
    }
    throw error;
  }
}

async function fetchPullRequest(client: GitHubClient, base: string, number: number, log: NonNullable<IngestOptions["log"]>): Promise<PullRequestInfo | undefined> {
  const body = await optionally(log, `pull request #${number}`, () => client.getJson(`${base}/pulls/${number}`));
  if (!isObject(body)) return undefined;
  const user = isObject(body.user) ? body.user : {};
  const head = isObject(body.head) ? body.head : {};
  const title = text(body.title);
  const author = text(user.login);
  const url = webUrl(body.html_url);
  const headSha = text(head.sha);
  if (integer(body.number) !== number || title === undefined || author === undefined || url === undefined || headSha === undefined) {
    log("github.data_missing", { what: `pull request #${number}`, code: "incomplete" });
    return undefined;
  }
  return { number, title, author, url, headSha };
}

async function findPullRequestNumber(client: GitHubClient, base: string, run: Json, log: NonNullable<IngestOptions["log"]>): Promise<number | undefined> {
  if (Array.isArray(run.pull_requests)) {
    for (const entry of run.pull_requests) {
      const number = isObject(entry) ? integer(entry.number) : undefined;
      if (number !== undefined) return number;
    }
  }
  // A pull request from a fork reports no pull_requests on its run, so ask which pull requests contain this commit.
  const event = text(run.event);
  if (event === undefined || !event.startsWith("pull_request")) return undefined;
  const sha = text(run.head_sha);
  const body = sha === undefined ? undefined : await optionally(log, "pull requests of the commit", () => client.getJson(`${base}/commits/${sha}/pulls`));
  if (!Array.isArray(body)) return undefined;
  for (const entry of body) {
    const number = isObject(entry) ? integer(entry.number) : undefined;
    if (number !== undefined) return number;
  }
  return undefined;
}

async function changedFiles(
  client: GitHubClient,
  base: string,
  sha: string,
  pr: PullRequestInfo | undefined,
  log: NonNullable<IngestOptions["log"]>
): Promise<{ files: string[]; source: ChangedFilesSource }> {
  const names = (entries: unknown[]): string[] =>
    entries.flatMap((entry) => (isObject(entry) && text(entry.filename) !== undefined ? [entry.filename as string] : [])).slice(0, MAX_CHANGED_FILES);

  // The pull request's file list describes its current head; it only matches this run if the head has not moved since.
  if (pr !== undefined && pr.headSha === sha) {
    const result = await optionally(log, `files of pull request #${pr.number}`, () =>
      client.paginate(`${base}/pulls/${pr.number}/files`, {}, (body) => (Array.isArray(body) ? body : []), MAX_FILE_PAGES)
    );
    if (result !== undefined) return { files: names(result.items), source: "pull_request" };
  }
  const commit = await optionally(log, "files of the commit", () => client.getJson(`${base}/commits/${sha}`));
  if (isObject(commit) && Array.isArray(commit.files)) return { files: names(commit.files), source: "commit" };
  return { files: [], source: "unavailable" };
}

async function build(client: GitHubClient, ref: GitHubRunRef, now: () => Date, log: NonNullable<IngestOptions["log"]>): Promise<FailedCiRun> {
  const [owner, repo] = ref.repository.split("/") as [string, string];
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  const run = await client.getJson(`${base}/actions/runs/${ref.runId}/attempts/${ref.attempt}`);
  if (!isObject(run) || integer(run.id) !== ref.runId || integer(run.run_attempt) !== ref.attempt) {
    throw bad("GitHub returned a different workflow run or attempt than the one requested");
  }
  if (run.status !== "completed" || run.conclusion !== "failure") {
    throw githubStageError("GITHUB_RUN_NOT_FAILED", `run ${ref.runId} attempt ${ref.attempt} is ${String(run.status)}/${String(run.conclusion)}, not a failure`);
  }
  const sha = text(run.head_sha);
  const runUrl = webUrl(run.html_url);
  const workflowName = text(run.name) ?? text(run.path);
  if (sha === undefined || runUrl === undefined || workflowName === undefined) throw bad("the workflow run lacks its commit, name or URL");

  const jobs = await client.paginate(`${base}/actions/runs/${ref.runId}/attempts/${ref.attempt}/jobs`, {}, (body) => arrayField(body, "jobs"), MAX_JOB_PAGES);
  const failedJobs = jobs.items
    .filter(isObject)
    .filter((job) => job.conclusion === "failure" && integer(job.id) !== undefined && text(job.name) !== undefined)
    .sort((a, b) => (Date.parse(text(a.completed_at) ?? "") || Infinity) - (Date.parse(text(b.completed_at) ?? "") || Infinity) || (integer(a.id) ?? 0) - (integer(b.id) ?? 0));
  const job = failedJobs[0];
  if (job === undefined) {
    throw githubStageError("GITHUB_NO_FAILED_JOB", `no job of run ${ref.runId} attempt ${ref.attempt} has conclusion "failure" (${jobs.items.length} jobs read)`);
  }
  const jobId = integer(job.id) as number;
  const failedStep = Array.isArray(job.steps)
    ? job.steps.filter(isObject).find((step) => step.conclusion === "failure" && text(step.name) !== undefined)
    : undefined;

  let tail;
  try {
    tail = await client.getLogTail(`${base}/actions/jobs/${jobId}/logs`, { maxBytes: LOG_MAX_BYTES, keepLines: LOG_KEEP_LINES });
  } catch (error) {
    if (error instanceof GitHubApiError && (error.code === "GITHUB_NOT_FOUND" || error.code === "GITHUB_GONE")) {
      throw githubStageError("GITHUB_LOGS_UNAVAILABLE", `the log of job ${jobId} is no longer available (logs expire); there is no evidence to investigate`);
    }
    throw error;
  }
  const logLines = tail.lines.map(normalizeLogLine);
  if (logLines.every((line) => line.trim() === "")) {
    throw githubStageError("GITHUB_LOGS_UNAVAILABLE", `the log of job ${jobId} is empty; there is no evidence to investigate`);
  }

  const prNumber = await findPullRequestNumber(client, base, run, log);
  const pullRequest = prNumber === undefined ? undefined : await fetchPullRequest(client, base, prNumber, log);
  const files = await changedFiles(client, base, sha, pullRequest, log);

  const failure: FailedCiRun = {
    schemaVersion: 2,
    source: { kind: "github-api", apiUrl: client.apiUrl, fetchedAt: now().toISOString() },
    repository: ref.repository,
    commit: { sha, branch: text(run.head_branch) ?? null },
    pullRequest: pullRequest ?? null,
    workflow: {
      name: workflowName,
      runId: ref.runId,
      runUrl,
      attempt: ref.attempt,
      conclusion: "failure",
      event: text(run.event) ?? null
    },
    failedJob: {
      id: jobId,
      name: text(job.name) as string,
      failedStep: failedStep === undefined ? null : (text(failedStep.name) as string),
      // GitHub does not say which command a step ran, and guessing it from the log would be inventing it.
      command: null,
      otherFailedJobs: failedJobs.slice(1, 1 + MAX_OTHER_JOBS).map((other) => text(other.name) as string),
      logLinesNotRetained: tail.omittedLines,
      log: logLines
    },
    changedFiles: files.files,
    changedFilesSource: files.source
  };
  log("github.ingested", {
    runId: ref.runId,
    attempt: ref.attempt,
    jobId,
    failedStep: failure.failedJob.failedStep !== null,
    logLines: logLines.length,
    logLinesNotRetained: tail.omittedLines,
    pullRequest: failure.pullRequest?.number ?? null,
    changedFiles: files.files.length,
    changedFilesSource: files.source,
    jobsTruncated: jobs.truncated
  });
  return failure;
}

/** A GitHub client failure becomes a `load_failure` stage error whose code is in its message, so retry rules and the watcher can read it. */
function asStageError(error: unknown): Error {
  if (error instanceof StageError) return error;
  if (error instanceof GitHubApiError) return githubStageError(error.code, error.message);
  return githubStageError("GITHUB_BAD_RESPONSE", error instanceof Error ? error.message : String(error));
}

/**
 * Builds the normalized failure for one workflow run attempt from the GitHub REST API. Read-only: it issues GET requests
 * only. Anything GitHub does not provide is left null or empty rather than guessed, and a run with no failed job or no
 * log is refused because there would be no evidence to check a diagnosis against.
 */
export async function ingestGitHubFailure(client: GitHubClient, ref: GitHubRunRef, options: IngestOptions = {}): Promise<FailedCiRun> {
  const log = options.log ?? (() => undefined);
  const scoped = client.scoped({
    signal: AbortSignal.timeout(options.deadlineMs ?? DEFAULT_INGEST_DEADLINE_MS),
    observer: (event) => log("github.request", { ...event })
  });
  try {
    return await build(scoped, ref, options.now ?? (() => new Date()), log);
  } catch (error) {
    throw asStageError(error);
  }
}
