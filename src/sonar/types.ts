/** Codes of the SonarQube client and of the intelligence stage. They are recorded in checkpoints, logs and the morning report. */
export const SONAR_ERROR_CODES = [
  "SONAR_NOT_CONFIGURED",
  "SONAR_NOT_APPLICABLE",
  "SONAR_UNAUTHORIZED",
  "SONAR_FORBIDDEN",
  "SONAR_NOT_FOUND",
  "SONAR_RATE_LIMITED",
  "SONAR_SERVER_ERROR",
  "SONAR_NETWORK_ERROR",
  "SONAR_TIMEOUT",
  "SONAR_BAD_RESPONSE",
  "SONAR_REQUEST_REJECTED",
  "SONAR_NO_ANALYSIS"
] as const;
export type SonarErrorCode = (typeof SONAR_ERROR_CODES)[number];

/**
 * What Redline knows about SonarQube for one failure.
 *  - `available`: every section was retrieved; `partial`: some were not; `unavailable`: SonarQube is configured but nothing usable came back.
 *  - `not_configured`: no Sonar settings; `not_applicable`: the failure is sample data, so SonarQube was deliberately not asked.
 * Only `available` and `partial` carry findings, and none of the five means "the quality gate passed".
 */
export const SONAR_STATUSES = ["available", "partial", "unavailable", "not_configured", "not_applicable"] as const;
export type SonarStatus = (typeof SONAR_STATUSES)[number];

/** `NONE` is SonarQube's own word for "no quality gate is attached to this analysis"; it is not a pass. */
export const SONAR_GATE_STATUSES = ["OK", "WARN", "ERROR", "NONE"] as const;
export type SonarGateStatus = (typeof SONAR_GATE_STATUSES)[number];

/** Which analysis the findings belong to. `baseline_main` is the main branch's analysis, used only when nothing closer exists. */
export const SONAR_SCOPES = ["pull_request", "branch", "baseline_main"] as const;
export type SonarScope = (typeof SONAR_SCOPES)[number];

/** Whether the analysed commit is the failing commit: `unknown` when SonarQube did not say which commit it analysed. */
export const SONAR_COMMIT_MATCHES = ["exact", "different", "unknown"] as const;
export type SonarCommitMatch = (typeof SONAR_COMMIT_MATCHES)[number];

export type SonarAnalysis = {
  scope: SonarScope;
  pullRequest: string | null;
  branch: string | null;
  analysisDate: string | null;
  commitSha: string | null;
  commitMatch: SonarCommitMatch;
  /** Why this analysis was chosen, and what it can and cannot say about the failing change. */
  note: string;
};

export type SonarCondition = { metric: string; status: string; comparator: string | null; threshold: string | null; actual: string | null };
export type SonarGate = { status: SonarGateStatus; conditions: SonarCondition[] };

/** A metric SonarQube did not report is `null`, never 0: a project without coverage data has no coverage, not 0% coverage. */
export type SonarMetric = { key: string; value: string | null };

export type SonarIssue = {
  key: string;
  rule: string | null;
  type: string | null;
  severity: string | null;
  status: string | null;
  /** Repository-relative file path, when SonarQube gave one. Untrusted text. */
  path: string | null;
  line: number | null;
  /** Untrusted text, already stripped of control characters and truncated. */
  message: string;
  inChangedFile: boolean;
};

export type SonarIssues = {
  /** `all_open`: every open issue of the analysis. `changed_files`: only issues in files the change touches. */
  query: "all_open" | "changed_files";
  total: number;
  items: SonarIssue[];
  /** More issues exist than were retrieved, so an absent issue is not evidence that it does not exist. */
  truncated: boolean;
};

/** One part of the picture that may be missing on its own. A missing part is never filled with a default. */
export type SonarSection<T> = { state: "available"; data: T } | { state: "unavailable"; code: SonarErrorCode; reason: string };

export type SonarSubject = { pullRequest: number | null; branch: string | null; commitSha: string };

export type SonarIntelligence = {
  schemaVersion: 1;
  status: SonarStatus;
  reasonCode: SonarErrorCode | null;
  reason: string | null;
  host: string | null;
  projectKey: string | null;
  fetchedAt: string | null;
  /** What the failure is about, for comparison with what SonarQube analysed. */
  subject: SonarSubject;
  analysis: SonarAnalysis | null;
  qualityGate: SonarSection<SonarGate> | null;
  metrics: SonarSection<SonarMetric[]> | null;
  issues: SonarSection<SonarIssues> | null;
};

/** True only for an analysis of the failing commit itself, never for a baseline or an analysis of some other commit. */
export function isAttributable(analysis: SonarAnalysis | null): boolean {
  return analysis !== null && analysis.scope !== "baseline_main" && analysis.commitMatch === "exact";
}
