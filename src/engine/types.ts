import type { Localization } from "../localize/types.ts";
import type { SonarIntelligence } from "../sonar/types.ts";

export const STAGES = [
  "load_failure",
  "investigate_failure",
  "localize_failure",
  "gather_sonar_intelligence",
  "plan_repair",
  "verify_plan",
  "write_morning_report"
] as const;
export type StageName = (typeof STAGES)[number];

export const CATEGORIES = ["test", "lint", "type_check", "dependency", "infrastructure", "unknown"] as const;
export type FailureCategory = (typeof CATEGORIES)[number];

export const RISK_LEVELS = ["low", "medium", "high", "unknown"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const ACTION_TYPES = ["attempt_repair", "gather_more_information", "report_infrastructure", "escalate_to_human"] as const;
export type RecommendedActionType = (typeof ACTION_TYPES)[number];

export type PlanAction = "attempt_fix" | "report_only" | "escalate";
export type ReportOutcome = "fix_plan_verified" | "no_code_change" | "escalated" | "verification_failed";

// Stage payloads are `type` aliases (not interfaces) so they stay assignable to Omega's JSON types.
export type Evidence = { line: number; text: string };

/** Where a failure came from. A fixture is fictional sample data; `github-api` is real data fetched read-only from GitHub. */
export type FailureSource = { kind: "fixture"; description: string } | { kind: "github-api"; apiUrl: string; fetchedAt: string };

export type PullRequestInfo = { number: number; title: string; headSha: string; author: string; url: string };

/** How `changedFiles` was obtained. `unavailable` means it is empty because GitHub gave no usable answer. */
export type ChangedFilesSource = "pull_request" | "commit" | "unavailable";

/** The normalized failure every stage after `load_failure` consumes. Fields GitHub may not provide are nullable, never invented. */
export type FailedCiRun = {
  schemaVersion: 2;
  source: FailureSource;
  repository: string;
  commit: { sha: string; branch: string | null };
  pullRequest: PullRequestInfo | null;
  workflow: { name: string; runId: number; runUrl: string; attempt: number; conclusion: string; event: string | null };
  failedJob: {
    id: number | null;
    name: string;
    failedStep: string | null;
    command: string | null;
    otherFailedJobs: string[];
    /** Earlier log lines dropped to bound the stored size; `log` keeps the tail. Line numbers count from the first kept line. */
    logLinesNotRetained: number;
    log: string[];
  };
  changedFiles: string[];
  changedFilesSource: ChangedFilesSource;
};

/** What the `load_failure` stage is asked to load. A GitHub reference carries no credentials: the client comes from the run context. */
export type FailureInput =
  | { kind: "fixture"; fixturePath: string }
  | { kind: "github"; repository: string; runId: number; attempt: number };

export type InvestigationProvenance = {
  agent: "failure-investigator";
  provider: string;
  providerKind: "live" | "scripted";
  /** The model name the provider reports (for example `qwen3:4b`), when known. */
  model: string | null;
  /** Model turns of the attempt that produced this diagnosis: the reply, plus one repair turn if the first reply needed it. */
  modelCalls: number;
  repairs: number;
  /**
   * What the provider reported for that attempt. `inputTokens` is the prompt the model read and `outputTokens` what it
   * generated; `totalTokens` is their sum (or the provider's own total when it reports no split). A figure the provider did
   * not report is `null`, never a guess, and `totalTokens` is never presented as generated tokens.
   */
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  /** HTTP requests sent to the model server in that attempt (a resend of a stalled stream counts), how many failed, and how many were retries. */
  providerRequests: number | null;
  failedProviderRequests: number | null;
  providerRetries: number | null;
  /** Wall time spent inside those requests, failed ones included, and the time to the first byte of the answer that was used. */
  modelLatencyMs: number | null;
  firstByteMs: number | null;
  durationMs: number;
};

/** The Failure Investigator's validated diagnosis. Every evidence line has been checked against the supplied log. */
export type Investigation = {
  category: FailureCategory;
  confidence: number;
  rootCause: string;
  evidence: Evidence[];
  suspectedFiles: string[];
  /**
   * File paths the model suggested that no log line prints, so nothing backs them. They are never used to scope a repair and are
   * not evidence; they are kept only so a human can see what the model suspected. Untrusted text, already cleaned and bounded.
   */
  unverifiedSuspectedFiles: string[];
  recommendedAction: { type: RecommendedActionType; detail: string };
  repairRisk: RiskLevel;
  humanReviewRequired: boolean;
  provenance: InvestigationProvenance;
};

export type RepairPlan = {
  category: FailureCategory;
  action: PlanAction;
  risk: RiskLevel;
  humanReviewRequired: boolean;
  policyRule: string;
  summary: string;
  suspectedRootCause: string;
  expectedFiles: string[];
  evidence: Evidence[];
  safetyRationale: string;
  requiredVerification: string[];
  /** How SonarQube's findings (or their absence) affected this decision. Empty only in a plan checkpointed before SonarQube support. */
  sonarNotes: string[];
  /** Why each expected file is in scope: named by log evidence, and/or directly imported by a failing test (verified localization). */
  expectedFileBasis: { path: string; bases: ExpectedFileBasis[] }[];
  /** What test-to-source localization contributed to the decision. Empty only in a plan checkpointed before localization existed. */
  localizationNotes: string[];
};

export type ExpectedFileBasis = "log" | "test_import";

export type VerificationCheck = { name: string; passed: boolean; detail: string };

export type VerificationResult = {
  status: "passed" | "failed";
  mode: "plan-dry-run";
  codeModified: false;
  checks: VerificationCheck[];
  note: string;
};

/**
 * The Failure Investigator's cost across every process that worked on a run, read from the execution log. A workflow attempt
 * is one execution of the investigate_failure stage; a model turn is one call Omega handed to the provider; a provider request
 * is one HTTP request actually sent (Omega may send several for one turn). Provider figures are `null` when the model has no
 * request telemetry (scripted replies).
 */
export type InvestigatorHistory = {
  workflowAttempts: number;
  failedAttempts: number;
  modelTurns: number;
  providerRequests: number | null;
  failedProviderRequests: number | null;
  providerRetries: number | null;
  modelLatencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Failed provider requests, and failed workflow attempts, by cause (for example `first_byte_timeout`). */
  failedRequestsByCause: { cause: string; count: number }[];
  failedAttemptsByCause: { cause: string; count: number }[];
};

export type RunHistory = {
  processes: number;
  resumes: number;
  reexecutedStages: string[];
  /** Model turns (responses and failed turns) across all processes. See `investigator` for the rest of the accounting. */
  investigatorModelCalls: number;
  investigator?: InvestigatorHistory;
};

export type MorningReport = {
  runId: string;
  generatedAt: string;
  outcome: ReportOutcome;
  headline: string;
  counts: { failuresInvestigated: number; plansVerified: number; escalated: number };
  history: RunHistory;
  repairHandoff?: { artifactPath: string; planDigest: string; eligible: boolean; blockedReasons: string[] };
  /** What SonarQube said (or that it said nothing). Absent only in a report written before SonarQube support. */
  sonar?: SonarIntelligence;
  /** What static test-to-source analysis found (or why it could not run). Absent only in a report written before localization. */
  localization?: Localization;
  markdownPath: string;
  markdown: string;
};
