import type { GitHubClient } from "./client.ts";
import { GitHubApiError } from "./client.ts";

export type FailedRunCandidate = {
  runId: number;
  attempt: number;
  createdAt: string;
  workflowName: string;
  event: string | null;
  url: string;
};

export type RunListing = { runs: FailedRunCandidate[]; truncated: boolean; malformed: number };

export const DEFAULT_MAX_PAGES = 5;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function repoBase(repository: string): string {
  const [owner, repo] = repository.split("/") as [string, string];
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

/** A run entry without a usable id, attempt and time is skipped (and counted) instead of guessed at. */
export function toCandidate(entry: unknown): FailedRunCandidate | undefined {
  if (!isObject(entry)) return undefined;
  const { id, run_attempt: attempt, created_at: createdAt } = entry;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return undefined;
  if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt <= 0) return undefined;
  if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) return undefined;
  const name = typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name : typeof entry.path === "string" ? entry.path : "workflow";
  return {
    runId: id,
    attempt,
    createdAt,
    workflowName: name,
    event: typeof entry.event === "string" ? entry.event : null,
    url: typeof entry.html_url === "string" ? entry.html_url : ""
  };
}

/**
 * Lists workflow runs that concluded with `failure` since `since`, oldest first. GitHub reports one entry per run: its
 * newest attempt, so a re-run that fails again appears here with a higher `attempt` and is a new candidate.
 */
export async function listFailedRuns(client: GitHubClient, repository: string, options: { since: Date; maxPages?: number }): Promise<RunListing> {
  const created = `>=${options.since.toISOString().replace(/\.\d{3}Z$/, "Z")}`;
  const { items, truncated } = await client.paginate(
    `${repoBase(repository)}/actions/runs`,
    { status: "failure", created },
    (body) => {
      const runs = isObject(body) ? body.workflow_runs : undefined;
      if (!Array.isArray(runs)) throw new GitHubApiError("GITHUB_BAD_RESPONSE", `GitHub's response has no "workflow_runs" list`, { retryable: true });
      return runs;
    },
    options.maxPages ?? DEFAULT_MAX_PAGES
  );
  const runs: FailedRunCandidate[] = [];
  let malformed = 0;
  for (const entry of items) {
    const candidate = toCandidate(entry);
    if (candidate === undefined) malformed += 1;
    else runs.push(candidate);
  }
  runs.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.runId - b.runId || a.attempt - b.attempt);
  return { runs, truncated, malformed };
}

export type SingleRun = { candidate: FailedRunCandidate; status: string; conclusion: string | null };

/** One workflow run's newest attempt, for `--github-run`. */
export async function getRun(client: GitHubClient, repository: string, runId: number): Promise<SingleRun> {
  const body = await client.getJson(`${repoBase(repository)}/actions/runs/${runId}`);
  const candidate = toCandidate(body);
  if (candidate === undefined || !isObject(body) || typeof body.status !== "string") {
    throw new GitHubApiError("GITHUB_BAD_RESPONSE", `GitHub's description of run ${runId} lacks its attempt or status`, { retryable: true });
  }
  return { candidate, status: body.status, conclusion: typeof body.conclusion === "string" ? body.conclusion : null };
}
