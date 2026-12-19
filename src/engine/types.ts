export const STAGES = [
  "load_failure",
  "investigate_failure",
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

export type FailedCiRun = {
  schemaVersion: 1;
  source: string;
  repository: string;
  pullRequest: { number: number; title: string; headSha: string; author: string; url: string };
  workflow: { name: string; runId: number; runUrl: string; attempt: number; conclusion: string };
  failedJob: { name: string; failedStep: string; command: string; log: string[] };
  changedFiles: string[];
};

export type InvestigationProvenance = {
  agent: "failure-investigator";
  provider: string;
  providerKind: "live" | "scripted";
  modelCalls: number;
  repairs: number;
  totalTokens: number | null;
  durationMs: number;
};

/** The Failure Investigator's validated diagnosis. Every evidence line has been checked against the supplied log. */
export type Investigation = {
  category: FailureCategory;
  confidence: number;
  rootCause: string;
  evidence: Evidence[];
  suspectedFiles: string[];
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
};

export type VerificationCheck = { name: string; passed: boolean; detail: string };

export type VerificationResult = {
  status: "passed" | "failed";
  mode: "plan-dry-run";
  codeModified: false;
  checks: VerificationCheck[];
  note: string;
};

export type RunHistory = { processes: number; resumes: number; reexecutedStages: string[]; investigatorModelCalls: number };

export type MorningReport = {
  runId: string;
  generatedAt: string;
  outcome: ReportOutcome;
  headline: string;
  counts: { failuresInvestigated: number; plansVerified: number; escalated: number };
  history: RunHistory;
  markdownPath: string;
  markdown: string;
};
