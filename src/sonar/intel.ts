import { normalizePath } from "../engine/investigator/log-view.ts";
import type { FailedCiRun } from "../engine/types.ts";
import { getMetrics, getQualityGate, listBranches, listPullRequests, searchIssues, type SonarBranch, type SonarPullRequest, type SonarRef } from "./api.ts";
import { SonarApiError, type SonarClient, type SonarRequestEvent } from "./client.ts";
import { cleanText } from "./sanitize.ts";
import type { SonarAnalysis, SonarCommitMatch, SonarErrorCode, SonarIntelligence, SonarSection, SonarSubject } from "./types.ts";

/** What the intelligence stage needs to reach SonarQube. The client holds the token; it is never stored in a checkpoint. */
export type SonarContext = { client: SonarClient; projectKey: string };

/** Beyond this many changed files the issue query is not narrowed to files (the URL would grow without bound). */
export const MAX_FILE_KEYS = 40;

export type GatherOptions = {
  now?: () => Date;
  log?: (event: string, data: Record<string, unknown>) => void;
  /** Total deadline for every SonarQube request of this stage. */
  signal?: AbortSignal;
};

export function subjectOf(failure: FailedCiRun): SonarSubject {
  return { pullRequest: failure.pullRequest?.number ?? null, branch: failure.commit.branch, commitSha: failure.commit.sha };
}

function empty(subject: SonarSubject): SonarIntelligence {
  return {
    schemaVersion: 1,
    status: "unavailable",
    reasonCode: null,
    reason: null,
    host: null,
    projectKey: null,
    fetchedAt: null,
    subject,
    analysis: null,
    qualityGate: null,
    metrics: null,
    issues: null
  };
}

/** SonarQube was never asked, because no Sonar settings exist. This is not a quality gate result. */
export function notConfigured(failure: FailedCiRun): SonarIntelligence {
  return {
    ...empty(subjectOf(failure)),
    status: "not_configured",
    reasonCode: "SONAR_NOT_CONFIGURED",
    reason: "SonarQube is not configured (set SONAR_TOKEN and SONAR_PROJECT_KEY); no Sonar assessment was made"
  };
}

/** Sample data names a repository, commit and pull request that do not exist, so SonarQube must not be asked about them. */
export function notApplicable(failure: FailedCiRun): SonarIntelligence {
  return {
    ...empty(subjectOf(failure)),
    status: "not_applicable",
    reasonCode: "SONAR_NOT_APPLICABLE",
    reason: "the failure is sample data with a fictional repository, commit and pull request, so SonarQube was not queried"
  };
}

function matchOf(analysedSha: string | null, failure: FailedCiRun): SonarCommitMatch {
  if (analysedSha === null) return "unknown";
  const wanted = [failure.commit.sha, failure.pullRequest?.headSha].filter((sha): sha is string => sha !== undefined);
  return wanted.some((sha) => sha.toLowerCase() === analysedSha.toLowerCase()) ? "exact" : "different";
}

/**
 * Picks the analysis that speaks about this failure, closest first: the pull request's own analysis, else the branch's, else
 * (only as a labelled baseline) the main branch. A branch or pull request that SonarQube lists but never analysed does not count.
 */
export function chooseAnalysis(failure: FailedCiRun, pullRequests: readonly SonarPullRequest[], branches: readonly SonarBranch[]): SonarAnalysis | null {
  const number = failure.pullRequest?.number ?? null;
  let missing: string;
  if (number !== null) {
    const found = pullRequests.find((pr) => pr.key === String(number) && pr.analysisDate !== null);
    if (found) {
      return {
        scope: "pull_request",
        pullRequest: found.key,
        branch: found.branch,
        analysisDate: found.analysisDate,
        commitSha: found.commitSha,
        commitMatch: matchOf(found.commitSha, failure),
        note: `SonarQube's analysis of pull request #${number}`
      };
    }
    missing = `SonarQube has no analysis of pull request #${number}`;
  } else if (failure.commit.branch !== null) {
    const found = branches.find((branch) => branch.name === failure.commit.branch && branch.analysisDate !== null);
    if (found) {
      return {
        scope: "branch",
        pullRequest: null,
        branch: found.name,
        analysisDate: found.analysisDate,
        commitSha: found.commitSha,
        commitMatch: matchOf(found.commitSha, failure),
        note: `SonarQube's latest analysis of branch ${found.name}`
      };
    }
    missing = `SonarQube has no analysis of branch ${cleanText(failure.commit.branch, 100)}`;
  } else {
    missing = "the failing run is tied to neither a pull request nor a branch";
  }
  const main = branches.find((branch) => branch.isMain && branch.analysisDate !== null);
  if (main === undefined) return null;
  return {
    scope: "baseline_main",
    pullRequest: null,
    branch: main.name,
    analysisDate: main.analysisDate,
    commitSha: main.commitSha,
    commitMatch: matchOf(main.commitSha, failure),
    note: `${missing}; these are the main-branch baseline figures, which say nothing about this change`
  };
}

async function section<T>(read: () => Promise<T>): Promise<SonarSection<T>> {
  try {
    return { state: "available", data: await read() };
  } catch (error) {
    if (error instanceof SonarApiError) return { state: "unavailable", code: error.code, reason: cleanText(error.message, 300) };
    throw error;
  }
}

function unavailable(base: SonarIntelligence, code: SonarErrorCode, reason: string, now: Date): SonarIntelligence {
  return { ...base, status: "unavailable", reasonCode: code, reason: cleanText(reason, 300), fetchedAt: now.toISOString() };
}

/**
 * Reads, with GET requests only, what SonarQube says about the failing change. It never throws for a SonarQube problem:
 * every problem becomes an explicit `unavailable` status or section, so a missing answer can never be mistaken for a good one.
 */
export async function gatherSonarIntelligence(failure: FailedCiRun, sonar: SonarContext, options: GatherOptions = {}): Promise<SonarIntelligence> {
  const now = options.now ?? (() => new Date());
  const observer = (event: SonarRequestEvent): void => options.log?.("sonar.request", { ...event });
  const client = sonar.client.scoped({ observer, ...(options.signal ? { signal: options.signal } : {}) });
  const base: SonarIntelligence = { ...empty(subjectOf(failure)), host: client.host, projectKey: sonar.projectKey };

  let analysis: SonarAnalysis | null;
  try {
    const hasPullRequest = failure.pullRequest !== null;
    const pullRequests = hasPullRequest ? await listPullRequests(client, sonar.projectKey) : [];
    const ownPullRequest = hasPullRequest && pullRequests.some((pr) => pr.key === String(failure.pullRequest?.number) && pr.analysisDate !== null);
    const branches = ownPullRequest ? [] : await listBranches(client, sonar.projectKey);
    analysis = chooseAnalysis(failure, pullRequests, branches);
  } catch (error) {
    if (!(error instanceof SonarApiError)) throw error;
    return unavailable(base, error.code, error.message, now());
  }
  if (analysis === null) {
    return unavailable(base, "SONAR_NO_ANALYSIS", "SonarQube has no analysis of this pull request, this branch or the main branch yet", now());
  }

  const ref: SonarRef = analysis.pullRequest !== null ? { pullRequest: analysis.pullRequest } : { branch: analysis.branch ?? "" };
  const changed = new Set(failure.changedFiles.map(normalizePath));
  // For a branch or baseline analysis, only the files this change touches are relevant (the rest of the project is not).
  const narrow = analysis.scope !== "pull_request" && changed.size > 0 && changed.size <= MAX_FILE_KEYS;
  const qualityGate = await section(() => getQualityGate(client, sonar.projectKey, ref));
  const metrics = await section(() => getMetrics(client, sonar.projectKey, ref));
  const issues = await section(async () => {
    const found = await searchIssues(client, sonar.projectKey, ref, {
      changedFiles: changed,
      ...(narrow ? { componentKeys: [...changed].map((file) => `${sonar.projectKey}:${file}`) } : {})
    });
    return { query: narrow ? ("changed_files" as const) : ("all_open" as const), ...found };
  });

  const sections = [qualityGate, metrics, issues];
  const missing = sections.filter((entry) => entry.state === "unavailable");
  const first = missing[0];
  return {
    ...base,
    status: missing.length === 0 ? "available" : missing.length === sections.length ? "unavailable" : "partial",
    reasonCode: first?.state === "unavailable" ? first.code : null,
    reason: first?.state === "unavailable" ? first.reason : null,
    fetchedAt: now().toISOString(),
    analysis,
    qualityGate,
    metrics,
    issues
  };
}
