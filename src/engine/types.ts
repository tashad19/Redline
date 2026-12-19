export const STAGES = [
  "load_failure",
  "classify_failure",
  "plan_repair",
  "verify_plan",
  "write_morning_report"
] as const;
export type StageName = (typeof STAGES)[number];

export type FailureCategory = "test" | "lint" | "type-check" | "dependency" | "infrastructure" | "unknown";
export type RiskLevel = "low" | "medium" | "high" | "unknown";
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

export type Classification = {
  category: FailureCategory;
  confidence: "high" | "low";
  rationale: string;
  evidence: Evidence[];
  errorCodes: string[];
  referencedFiles: string[];
  candidates: { category: FailureCategory; matches: number }[];
};

export type RepairPlan = {
  category: FailureCategory;
  action: PlanAction;
  risk: RiskLevel;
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

export type RunHistory = { processes: number; resumes: number; reexecutedStages: string[] };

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
