import { readFileSync } from "node:fs";
import { StageError } from "./errors.ts";
import { parseFailedCiRun } from "./guards.ts";
import { findEvidenceProblems, normalizePath } from "./investigator/log-view.ts";
import type {
  FailedCiRun,
  FailureCategory,
  Investigation,
  MorningReport,
  RepairPlan,
  ReportOutcome,
  RiskLevel,
  RunHistory,
  VerificationCheck,
  VerificationResult
} from "./types.ts";

/** Stage 1: read and validate a failed CI run. */
export function loadFailure(fixturePath: string): FailedCiRun {
  const stage = "load_failure";
  let raw: string;
  try {
    raw = readFileSync(fixturePath, "utf8");
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") throw new StageError(stage, "FIXTURE_NOT_FOUND", `fixture not found: ${fixturePath}`);
    throw new StageError(stage, "FIXTURE_UNREADABLE", `cannot read fixture ${fixturePath}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new StageError(stage, "FIXTURE_INVALID_JSON", `fixture is not valid JSON: ${(error as Error).message}`);
  }
  const failure = parseFailedCiRun(stage, parsed, "FIXTURE_INVALID_SCHEMA");
  // Only the GitHub ingestion may produce real-data failures; a file must not be able to pass itself off as one.
  if (failure.source.kind !== "fixture") {
    throw new StageError(stage, "FIXTURE_INVALID_SCHEMA", 'a fixture file must have source.kind "fixture"; only the GitHub ingestion produces "github-api" failures');
  }
  return failure;
}

const PROTECTED_PATHS: readonly RegExp[] = [
  /(^|\/)migrations?(\/|$)/i,
  /(^|\/)(?:auth|authn|authz|security)(\/|\.|$)/i,
  /(^|\/)\.github\/workflows\//,
  /(^|\/)\.env/,
  /secrets?/i,
  /\.sql$/i,
  /(^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/
];

export function isProtectedPath(file: string): boolean {
  return PROTECTED_PATHS.some((pattern) => pattern.test(file));
}

/** An automated repair is only planned at or above this confidence. */
export const MIN_ATTEMPT_CONFIDENCE = 0.7;

const RISK_RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, unknown: 3 };

export function maxRisk(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b;
}

type Decision = Pick<RepairPlan, "action" | "risk" | "policyRule" | "safetyRationale">;

/**
 * The trust boundary. It is deterministic code, separate from the Investigator: the model's diagnosis can only make the
 * outcome stricter (escalate, or a higher risk). It can never unlock an action the policy forbids.
 */
function decidePolicy(investigation: Investigation, expectedFiles: readonly string[]): Decision {
  const { category } = investigation;
  if (category === "unknown" || investigation.confidence < MIN_ATTEMPT_CONFIDENCE) {
    return {
      action: "escalate",
      risk: "unknown",
      policyRule: "uncertain-failure",
      safetyRationale: "The failure is unknown or the diagnosis is not confident enough, so Redline reports uncertainty instead of guessing at a fix."
    };
  }
  if (category === "infrastructure") {
    return {
      action: "report_only",
      risk: "low",
      policyRule: "infrastructure-never-modify-code",
      safetyRationale: "The failure matches CI platform signatures; changing application code cannot fix it and could hide the real problem."
    };
  }
  if (investigation.humanReviewRequired) {
    return {
      action: "escalate",
      risk: maxRisk(investigation.repairRisk, "medium"),
      policyRule: "investigator-requested-review",
      safetyRationale: "The Failure Investigator asked for human review, and Redline never overrides that request."
    };
  }
  if (investigation.recommendedAction.type !== "attempt_repair") {
    return {
      action: "escalate",
      risk: investigation.repairRisk,
      policyRule: "investigator-did-not-recommend-repair",
      safetyRationale: `The Failure Investigator recommended ${investigation.recommendedAction.type}, not a repair.`
    };
  }
  if (category === "dependency") {
    return {
      action: "escalate",
      risk: "high",
      policyRule: "dependency-change-needs-approval",
      safetyRationale: "Dependency and lockfile changes affect the supply chain and need a human decision."
    };
  }
  if (expectedFiles.length === 0) {
    return {
      action: "escalate",
      risk: "unknown",
      policyRule: "cannot-localise-failure",
      safetyRationale: "No file changed by this pull request is implicated in the logs, so the fix cannot be scoped safely."
    };
  }
  const protectedFiles = expectedFiles.filter(isProtectedPath);
  if (protectedFiles.length > 0) {
    return {
      action: "escalate",
      risk: "high",
      policyRule: "protected-path",
      safetyRationale: `The fix would touch protected paths (${protectedFiles.join(", ")}); these always require human approval.`
    };
  }
  if (investigation.repairRisk === "high" || investigation.repairRisk === "unknown") {
    return {
      action: "escalate",
      risk: investigation.repairRisk,
      policyRule: "investigator-high-risk",
      safetyRationale: `The Failure Investigator rates the repair risk as ${investigation.repairRisk}; that always needs a human.`
    };
  }
  switch (category) {
    case "lint":
      return {
        action: "attempt_fix",
        risk: maxRisk("low", investigation.repairRisk),
        policyRule: "lint-auto-fix",
        safetyRationale: "Lint fixes are mechanical and limited to files this pull request already changes."
      };
    case "type_check":
      return {
        action: "attempt_fix",
        risk: maxRisk("medium", investigation.repairRisk),
        policyRule: "type-error-fix",
        safetyRationale: "A compile error in files this pull request changed; attempted with extra verification."
      };
    default:
      return {
        action: "attempt_fix",
        risk: maxRisk("medium", investigation.repairRisk),
        policyRule: "test-fix-with-reproduction",
        safetyRationale: "A test failure in files this pull request changed; the failure must be reproduced before any repair."
      };
  }
}

const VERIFICATION_BY_CATEGORY: Record<FailureCategory, readonly string[]> = {
  lint: ["Linter passes on changed files", "Type check passes", "Full test suite passes"],
  type_check: ["tsc --noEmit passes", "Full test suite passes", "SonarQube quality gate compared with baseline"],
  test: ["Failure reproduced before the fix", "Affected tests pass repeatedly", "Full test suite passes", "SonarQube quality gate compared with baseline"],
  dependency: [],
  infrastructure: [],
  unknown: []
};

/** Stage 3: turn the Investigator's diagnosis into a structured, policy-checked repair plan. */
export function planRepair(failure: FailedCiRun, investigation: Investigation): RepairPlan {
  const changed = new Set(failure.changedFiles.map(normalizePath));
  const expectedFiles =
    investigation.category === "infrastructure" || investigation.category === "unknown"
      ? []
      : [...new Set(investigation.suspectedFiles.map(normalizePath))].filter((file) => changed.has(file));
  const decision = decidePolicy(investigation, expectedFiles);
  const attempt = decision.action === "attempt_fix";
  return {
    category: investigation.category,
    ...decision,
    humanReviewRequired: decision.action === "escalate" || investigation.humanReviewRequired,
    summary: attempt
      ? `Attempt a ${decision.risk}-risk ${investigation.category} fix limited to ${expectedFiles.join(", ")}.`
      : decision.action === "report_only"
        ? "Make no code change; report the failure as an infrastructure problem."
        : "Make no code change; escalate to a human with the evidence gathered.",
    suspectedRootCause: investigation.rootCause,
    expectedFiles,
    evidence: investigation.evidence,
    requiredVerification: attempt ? [...VERIFICATION_BY_CATEGORY[investigation.category]] : []
  };
}

/** Stage 4: dry-run verification of the plan. No code exists to test yet, so this checks the plan's integrity. */
export function verifyPlan(failure: FailedCiRun, investigation: Investigation, plan: RepairPlan): VerificationResult {
  const check = (name: string, passed: boolean, detail: string): VerificationCheck => ({ name, passed, detail });
  const changed = new Set(failure.changedFiles.map(normalizePath));
  const attempt = plan.action === "attempt_fix";

  // Re-checked here, not trusted from the checkpoint: the evidence must still match the supplied log.
  const evidenceProblems = findEvidenceProblems(failure, plan.evidence, investigation.suspectedFiles);
  const investigated = new Set(investigation.evidence.map((item) => `${item.line}:${item.text}`));
  const unsupported = plan.evidence.filter((item) => !investigated.has(`${item.line}:${item.text}`));
  const outsideScope = plan.expectedFiles.filter((file) => !changed.has(normalizePath(file)));
  const looser =
    RISK_RANK[plan.risk] < RISK_RANK[investigation.repairRisk] || (investigation.humanReviewRequired && !plan.humanReviewRequired);

  const checks: VerificationCheck[] = [
    check(
      "evidence-present",
      plan.category === "unknown" || plan.evidence.length > 0,
      plan.evidence.length > 0 ? `${plan.evidence.length} evidence lines cited` : "no evidence cited"
    ),
    check(
      "evidence-matches-log",
      evidenceProblems.length === 0,
      evidenceProblems.length === 0 ? "every cited line and file appears verbatim in the job log" : evidenceProblems.join("; ")
    ),
    check(
      "plan-matches-investigation",
      plan.category === investigation.category && unsupported.length === 0 && plan.suspectedRootCause === investigation.rootCause,
      plan.category !== investigation.category
        ? `plan says ${plan.category}, investigation says ${investigation.category}`
        : unsupported.length > 0
          ? "the plan cites evidence the investigation did not"
          : "plan category, root cause and evidence agree with the investigation"
    ),
    check(
      "scope-within-pull-request",
      outsideScope.length === 0 && (!attempt || plan.expectedFiles.length > 0),
      outsideScope.length === 0 ? `${plan.expectedFiles.length} expected files, all changed by the pull request` : `outside the pull request: ${outsideScope.join(", ")}`
    ),
    check(
      "trust-boundary",
      !looser &&
        !(attempt && (plan.risk === "high" || plan.risk === "unknown")) &&
        !(attempt && (investigation.humanReviewRequired || investigation.confidence < MIN_ATTEMPT_CONFIDENCE || investigation.recommendedAction.type !== "attempt_repair")) &&
        !(plan.category === "infrastructure" && (attempt || plan.expectedFiles.length > 0)) &&
        !(attempt && plan.expectedFiles.some(isProtectedPath)),
      looser
        ? "the plan is less strict than the investigation asked for"
        : `action ${plan.action} is permitted for ${plan.risk} risk (${plan.policyRule})`
    )
  ];

  const passed = checks.every((item) => item.passed);
  return {
    status: passed ? "passed" : "failed",
    mode: "plan-dry-run",
    codeModified: false,
    checks,
    note: "Dry run: no code was modified and no tests or SonarQube analysis were executed. Those belong to later milestones."
  };
}

function fence(lines: readonly string[]): string {
  return ["```text", ...lines.map((line) => line.replaceAll("```", "'''")), "```"].join("\n");
}

/** Untrusted text (PR titles, job names, branches) placed in a Markdown line: one line, with link and HTML syntax neutralised. */
function inline(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[\\`[\]<>]/g, (char) => `\\${char}`)
    .trim();
}

/** A URL from GitHub is only linked when it is plain http(s); anything else is shown as text. */
function link(label: string, url: string): string {
  return /^https?:\/\/[^\s()<>]+$/.test(url) ? `[${label}](${url})` : label;
}

function describeSource(failure: FailedCiRun): string {
  const { source } = failure;
  if (source.kind === "fixture") {
    return `> Engine spike: the incident below is **${inline(source.description)}**. No GitHub API calls, Tirion changes or SonarQube analysis were made.`;
  }
  return (
    `> Source: **real GitHub API data** for \`${failure.repository}\` run ${failure.workflow.runId} (attempt ${failure.workflow.attempt}), fetched read-only at ${source.fetchedAt}. ` +
    "Nothing was written to GitHub. No Tirion changes or SonarQube analysis were made."
  );
}

function describeIncident(failure: FailedCiRun): string[] {
  const { pullRequest: pr, workflow, failedJob } = failure;
  const where = failure.commit.branch === null ? "" : ` on \`${inline(failure.commit.branch)}\``;
  const step = failedJob.failedStep === null ? "step not reported by GitHub" : `step "${inline(failedJob.failedStep)}"`;
  const command = failedJob.command === null ? "" : ` (\`${inline(failedJob.command)}\`)`;
  const changed =
    failure.changedFilesSource === "unavailable"
      ? "not available from GitHub (so no fix can be scoped)"
      : `${failure.changedFiles.length} (from the ${failure.changedFilesSource === "pull_request" ? "pull request" : "commit"})`;
  return [
    `- Repository: ${failure.repository}`,
    `- Commit: \`${failure.commit.sha}\`${where}${workflow.event === null ? "" : ` · event: ${inline(workflow.event)}`}`,
    pr === null
      ? "- Pull request: none associated with this run"
      : `- Pull request: ${link(`#${pr.number} ${inline(pr.title)}`, pr.url)} by ${inline(pr.author)}`,
    `- Workflow: ${link(`${inline(workflow.name)} / ${inline(failedJob.name)}`, workflow.runUrl)}, attempt ${workflow.attempt}, ${step}${command}`,
    ...(failedJob.otherFailedJobs.length > 0
      ? [`- Other failed jobs (not investigated): ${failedJob.otherFailedJobs.map((name) => inline(name)).join(", ")}`]
      : []),
    ...(failedJob.logLinesNotRetained > 0 ? [`- Log: the last ${failedJob.log.length} lines are kept; ${failedJob.logLinesNotRetained} earlier lines were not retained`] : []),
    `- Changed files: ${changed}`
  ];
}

function outcomeOf(plan: RepairPlan, verification: VerificationResult): ReportOutcome {
  if (verification.status === "failed") return "verification_failed";
  if (plan.action === "attempt_fix") return "fix_plan_verified";
  if (plan.action === "report_only") return "no_code_change";
  return "escalated";
}

const HEADLINES: Record<ReportOutcome, string> = {
  fix_plan_verified: "A repair plan was verified and is ready for the coding worker; no code has been changed.",
  no_code_change: "Infrastructure failure reported; no code was changed.",
  escalated: "Escalated to a human; no code was changed.",
  verification_failed: "The repair plan failed verification; escalated to a human and no code was changed."
};

function describeInvestigator(investigation: Investigation): string {
  const { provenance } = investigation;
  const model =
    provenance.providerKind === "scripted"
      ? `\`${provenance.provider}\` (recorded replies, not a live model)`
      : `\`${provenance.provider}\``;
  const calls = `${provenance.modelCalls} model call${provenance.modelCalls === 1 ? "" : "s"}, ${provenance.repairs} repair${provenance.repairs === 1 ? "" : "s"}`;
  const tokens = provenance.totalTokens === null ? "" : `, ${provenance.totalTokens} tokens`;
  return `Failure Investigator (Omega agent, read-only) using ${model}: ${calls}${tokens}`;
}

/** Stage 5: build the morning handover. The caller persists it. */
export function buildMorningReport(input: {
  runId: string;
  failure: FailedCiRun;
  investigation: Investigation;
  plan: RepairPlan;
  verification: VerificationResult;
  history: RunHistory;
  markdownPath: string;
  now: Date;
}): MorningReport {
  const { runId, failure, investigation, plan, verification, history, markdownPath, now } = input;
  const outcome = outcomeOf(plan, verification);
  const counts = {
    failuresInvestigated: 1,
    plansVerified: outcome === "fix_plan_verified" ? 1 : 0,
    escalated: outcome === "escalated" || outcome === "verification_failed" ? 1 : 0
  };

  const lines = [
    "# Redline Morning Report",
    "",
    `Run \`${runId}\` · generated ${now.toISOString()}`,
    "",
    describeSource(failure),
    "",
    `**${HEADLINES[outcome]}**`,
    "",
    "| Failures investigated | Plans verified | Escalated |",
    "|---|---|---|",
    `| ${counts.failuresInvestigated} | ${counts.plansVerified} | ${counts.escalated} |`,
    "",
    "## Incident",
    "",
    ...describeIncident(failure),
    "",
    "## Diagnosis",
    "",
    `- Category: **${investigation.category}** · confidence: ${Math.round(investigation.confidence * 100)}%`,
    `- Root cause: ${investigation.rootCause}`,
    `- Recommended next action: \`${investigation.recommendedAction.type}\`: ${investigation.recommendedAction.detail}`,
    `- Estimated repair risk: **${investigation.repairRisk}** · human review requested by the investigator: **${investigation.humanReviewRequired ? "yes" : "no"}**`,
    `- Investigated by: ${describeInvestigator(investigation)}`,
    "",
    "Evidence from the job log (each line was checked against the supplied log):",
    "",
    fence(plan.evidence.length > 0 ? plan.evidence.map((item) => `L${item.line}: ${item.text}`) : ["(none)"]),
    "",
    "## Repair plan",
    "",
    `- Action: **${plan.action}** · risk: **${plan.risk}** · rule: \`${plan.policyRule}\``,
    `- ${plan.summary}`,
    `- Expected files: ${plan.expectedFiles.length > 0 ? plan.expectedFiles.map((file) => `\`${file}\``).join(", ") : "none"}`,
    `- Why this is safe: ${plan.safetyRationale}`,
    ...(plan.requiredVerification.length > 0
      ? ["- Required verification before any pull request:", ...plan.requiredVerification.map((item) => `  - ${item}`)]
      : []),
    "",
    "## Plan verification (dry run)",
    "",
    ...verification.checks.map((item) => `- ${item.passed ? "PASS" : "FAIL"} \`${item.name}\`: ${item.detail}`),
    "",
    `_${verification.note}_`,
    "",
    "## Run history",
    "",
    `- Processes that worked on this run: ${history.processes} (${history.resumes} resumed from a checkpoint)`,
    `- Stages re-executed after an interruption or failure: ${history.reexecutedStages.length > 0 ? history.reexecutedStages.join(", ") : "none"}`,
    `- Investigator model calls across all processes: ${history.investigatorModelCalls}`,
    "",
    "## Needs your attention",
    "",
    outcome === "fix_plan_verified"
      ? "- Approve the plan so the coding worker can attempt it (not implemented in this spike)."
      : "- A human decision is required; see the diagnosis above.",
    ...(investigation.humanReviewRequired ? ["- The Failure Investigator explicitly asked for human review."] : []),
    "",
    "No code was modified. No pull requests were created or merged.",
    ""
  ];

  return {
    runId,
    generatedAt: now.toISOString(),
    outcome,
    headline: HEADLINES[outcome],
    counts,
    history,
    markdownPath,
    markdown: lines.join("\n")
  };
}
