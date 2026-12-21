import { readFileSync } from "node:fs";
import { StageError } from "./errors.ts";
import { parseFailedCiRun } from "./guards.ts";
import { findEvidenceProblems, normalizePath } from "./investigator/log-view.ts";
import { fence, inline, link } from "./markdown.ts";
import { assessSonar, type SonarAssessment } from "../sonar/assess.ts";
import { describeSonar } from "../sonar/report.ts";
import type { SonarIntelligence } from "../sonar/types.ts";
import { confirmedFiles, describeLocalizationEffect, findLocalizationProblems } from "../localize/validate.ts";
import { describeLocalization } from "../localize/report.ts";
import type { Localization } from "../localize/types.ts";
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

/** How SonarQube's findings change a decision: only ever stricter, and the plan records what it did. */
function applySonar(decision: Decision, assessment: SonarAssessment): { decision: Decision; notes: string[] } {
  if (decision.action !== "attempt_fix") {
    return { decision, notes: [`SonarQube did not change the decision, which was already ${decision.action} (${decision.policyRule}). ${assessment.summary}`] };
  }
  if (assessment.escalate !== null) {
    const { rule, risk, rationale } = assessment.escalate;
    return {
      decision: { action: "escalate", risk: maxRisk(decision.risk, risk), policyRule: rule, safetyRationale: rationale },
      notes: [`SonarQube turned an attempted repair into an escalation (${rule}). ${assessment.summary}`]
    };
  }
  if (RISK_RANK[assessment.riskFloor] > RISK_RANK[decision.risk]) {
    return {
      decision: { ...decision, risk: assessment.riskFloor },
      notes: [`SonarQube raised the repair risk from ${decision.risk} to ${assessment.riskFloor}. ${assessment.summary}`]
    };
  }
  return { decision, notes: [`SonarQube did not change the decision. ${assessment.summary}`] };
}

/** Stage 4: turn the Investigator's diagnosis, SonarQube's findings and the verified test-to-source localization into a structured, policy-checked repair plan. */
export function planRepair(failure: FailedCiRun, investigation: Investigation, sonar?: SonarIntelligence, localization?: Localization): RepairPlan {
  const changed = new Set(failure.changedFiles.map(normalizePath));
  // Files the model named, each of which must appear in the job log (checked when the diagnosis was validated).
  const named =
    investigation.category === "infrastructure" || investigation.category === "unknown"
      ? []
      : [...new Set(investigation.suspectedFiles.map(normalizePath))].filter((file) => changed.has(file));
  // Files a failing test directly imports, established from the repository's import statements. Only a localization that is
  // consistent with this failure is used, and only for a test failure: it can add scope, never relax a rule.
  const problems = localization === undefined ? [] : findLocalizationProblems(failure, localization);
  const imported = investigation.category === "test" && problems.length === 0 ? confirmedFiles(localization).filter((file) => changed.has(file)) : [];
  const expectedFiles = [...new Set([...named, ...imported])];
  const expectedFileBasis = expectedFiles.map((path) => ({
    path,
    bases: [...(named.includes(path) ? (["log"] as const) : []), ...(imported.includes(path) ? (["test_import"] as const) : [])]
  }));
  const localizationNote =
    problems.length > 0
      ? `The test-to-source localization was ignored because it is inconsistent with this failure (${problems[0]}).`
      : investigation.category === "test"
        ? describeLocalizationEffect(localization, imported.filter((file) => !named.includes(file)))
        : `Test-to-source localization is only used for test failures, and this is a ${investigation.category} failure.`;

  const assessment = assessSonar(sonar, expectedFiles);
  const { decision: base, notes } = applySonar(decidePolicy(investigation, expectedFiles), assessment);
  const decision =
    base.policyRule === "cannot-localise-failure" ? { ...base, safetyRationale: `${base.safetyRationale} ${localizationNote}` } : base;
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
    requiredVerification: attempt ? [...VERIFICATION_BY_CATEGORY[investigation.category], ...assessment.verification] : [],
    sonarNotes: notes,
    expectedFileBasis,
    localizationNotes: [localizationNote]
  };
}

/** Stage 4: dry-run verification of the plan. No code exists to test yet, so this checks the plan's integrity. */
export function verifyPlan(failure: FailedCiRun, investigation: Investigation, plan: RepairPlan, sonar?: SonarIntelligence, localization?: Localization): VerificationResult {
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

  // Recomputed from the Sonar data, not trusted from the plan: an attempted repair must respect what SonarQube said.
  const sonarAssessment = assessSonar(sonar, plan.expectedFiles);
  const sonarBlocks = attempt && sonarAssessment.escalate !== null;
  const sonarRiskTooLow = attempt && RISK_RANK[plan.risk] < RISK_RANK[sonarAssessment.riskFloor];
  const sonarConsistent = !sonarBlocks && !sonarRiskTooLow;
  const sonarDetail = sonarBlocks
    ? `an automated repair is planned, but ${sonarAssessment.escalate?.rationale ?? "SonarQube forbids it"}`
    : sonarRiskTooLow
      ? `the plan rates the repair ${plan.risk} risk, below the ${sonarAssessment.riskFloor} SonarQube requires`
      : sonarAssessment.summary;

  // Re-checked here, not trusted from the plan: a file may be in scope only because the model's log-backed diagnosis names it, or
  // because the localization shows a failing test directly importing it. This is separate from the log-evidence checks above.
  const localizationProblems = localization === undefined ? [] : findLocalizationProblems(failure, localization);
  const confirmed = new Set(localizationProblems.length === 0 ? confirmedFiles(localization).map(normalizePath) : []);
  const named = new Set(investigation.suspectedFiles.map(normalizePath));
  const basisOf = new Map(plan.expectedFileBasis.map((entry) => [normalizePath(entry.path), entry.bases]));
  const scopeProblems = [...localizationProblems];
  for (const file of plan.expectedFiles.map(normalizePath)) {
    const bases = basisOf.get(file) ?? [];
    if (bases.length === 0) scopeProblems.push(`${file} is in scope with no recorded basis`);
    if (bases.includes("log") && !named.has(file)) scopeProblems.push(`${file} claims log evidence the investigation does not cite`);
    if (bases.includes("test_import") && (plan.category !== "test" || !confirmed.has(file))) {
      scopeProblems.push(`${file} claims a verified test import that the localization does not confirm`);
    }
  }
  const imports = plan.expectedFiles.filter((file) => basisOf.get(normalizePath(file))?.includes("test_import")).length;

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
    ),
    check("sonar-consistency", sonarConsistent, sonarDetail),
    check(
      "scope-basis",
      scopeProblems.length === 0,
      scopeProblems.length === 0
        ? `${plan.expectedFiles.length} expected files: ${plan.expectedFiles.length - imports} by log evidence, ${imports} by a verified import from a failing test`
        : scopeProblems.join("; ")
    )
  ];

  const passed = checks.every((item) => item.passed);
  return {
    status: passed ? "passed" : "failed",
    mode: "plan-dry-run",
    codeModified: false,
    checks,
    note: "Dry run: no code was modified and no tests were run. Re-analysis of a fix by SonarQube belongs to a later milestone; the SonarQube and repository data above was only read."
  };
}

function describeSource(failure: FailedCiRun): string {
  const { source } = failure;
  if (source.kind === "fixture") {
    return `> Engine spike: the incident below is **${inline(source.description)}**. No GitHub API calls, Tirion changes or SonarQube queries were made.`;
  }
  return (
    `> Source: **real GitHub API data** for \`${failure.repository}\` run ${failure.workflow.runId} (attempt ${failure.workflow.attempt}), fetched read-only at ${source.fetchedAt}. ` +
    "Nothing was written to GitHub or SonarQube. No Tirion changes were made."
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

const seconds = (ms: number): string => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;

function describeInvestigator(investigation: Investigation): string {
  const { provenance } = investigation;
  const model =
    provenance.providerKind === "scripted"
      ? `\`${provenance.provider}\` (recorded replies, not a live model)`
      : `\`${provenance.provider}\``;
  const calls = `${provenance.modelCalls} model call${provenance.modelCalls === 1 ? "" : "s"}, ${provenance.repairs} repair${provenance.repairs === 1 ? "" : "s"}`;
  // Input and output are different quantities and are never merged: a total is shown as a total, and unknown figures are omitted.
  const parts: string[] = [];
  if (provenance.inputTokens !== null && provenance.outputTokens !== null) {
    parts.push(`${provenance.inputTokens} input + ${provenance.outputTokens} generated tokens`);
  } else {
    if (provenance.inputTokens !== null) parts.push(`${provenance.inputTokens} input tokens`);
    if (provenance.outputTokens !== null) parts.push(`${provenance.outputTokens} generated tokens`);
  }
  if (provenance.totalTokens !== null) parts.push(`${provenance.totalTokens} tokens in total`);
  if (provenance.providerRequests !== null) {
    const failed = provenance.failedProviderRequests ?? 0;
    parts.push(`${provenance.providerRequests} provider request${provenance.providerRequests === 1 ? "" : "s"}${failed > 0 ? ` (${failed} failed)` : ""}`);
  }
  if (provenance.firstByteMs !== null) parts.push(`first byte after ${seconds(provenance.firstByteMs)}`);
  return `Failure Investigator (Omega agent, read-only) using ${model}: ${calls}${parts.length > 0 ? `, ${parts.join(", ")}` : ""}`;
}

/** The run-history lines about the investigator: attempts, model turns, HTTP requests, latency and tokens, counted separately. */
function describeInvestigatorHistory(history: RunHistory): string[] {
  const lines = [`- Investigator model calls across all processes: ${history.investigatorModelCalls} (a model call is a response, or a turn that failed)`];
  const cost = history.investigator;
  if (cost === undefined) return lines;
  const causes = (list: { cause: string; count: number }[]): string => list.map((entry) => `${entry.cause} ×${entry.count}`).join(", ");
  lines.push(
    `- Investigation attempts: ${cost.workflowAttempts}${cost.failedAttempts > 0 ? ` (${cost.failedAttempts} failed${cost.failedAttemptsByCause.length > 0 ? `: ${causes(cost.failedAttemptsByCause)}` : ""})` : ""}`
  );
  if (cost.providerRequests !== null) {
    const failed = cost.failedProviderRequests ?? 0;
    const retries = cost.providerRetries ?? 0;
    lines.push(
      `- Model server requests: ${cost.providerRequests} sent, ${failed} failed${failed > 0 ? ` (${causes(cost.failedRequestsByCause)})` : ""}, ${retries} sent again after a failure inside the provider`
    );
    if (cost.modelLatencyMs !== null) lines.push(`- Total time in model requests, failed ones included: ${seconds(cost.modelLatencyMs)}`);
  }
  if (cost.inputTokens !== null || cost.outputTokens !== null) {
    const input = cost.inputTokens === null ? "input tokens unknown" : `${cost.inputTokens} input`;
    const output = cost.outputTokens === null ? "generated tokens unknown" : `${cost.outputTokens} generated`;
    lines.push(`- Tokens in successful responses: ${input}, ${output}`);
  }
  return lines;
}

/** Stage 5: build the morning handover. The caller persists it. */
export function buildMorningReport(input: {
  runId: string;
  failure: FailedCiRun;
  investigation: Investigation;
  plan: RepairPlan;
  verification: VerificationResult;
  history: RunHistory;
  repairHandoff?: MorningReport["repairHandoff"];
  sonar?: SonarIntelligence;
  localization?: Localization;
  markdownPath: string;
  now: Date;
}): MorningReport {
  const { runId, failure, investigation, plan, verification, history, repairHandoff, sonar, localization, markdownPath, now } = input;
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
    ...(investigation.unverifiedSuspectedFiles.length > 0
      ? [
          `- Files the model suggested that the log does not print (unverified, not evidence, never used to scope a fix): ${investigation.unverifiedSuspectedFiles.map((file) => `\`${inline(file)}\``).join(", ")}`
        ]
      : []),
    `- Recommended next action: \`${investigation.recommendedAction.type}\`: ${investigation.recommendedAction.detail}`,
    `- Estimated repair risk: **${investigation.repairRisk}** · human review requested by the investigator: **${investigation.humanReviewRequired ? "yes" : "no"}**`,
    `- Investigated by: ${describeInvestigator(investigation)}`,
    "",
    "Evidence from the job log (each line was checked against the supplied log):",
    "",
    fence(plan.evidence.length > 0 ? plan.evidence.map((item) => `L${item.line}: ${item.text}`) : ["(none)"]),
    "",
    "## Failure localisation",
    "",
    ...describeLocalization(localization, plan.localizationNotes),
    "",
    "## SonarQube",
    "",
    ...describeSonar(sonar, plan.sonarNotes),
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
    ...(repairHandoff
      ? [
          "## Verified-plan handoff",
          "",
          `- Artifact: \`${repairHandoff.artifactPath}\``,
          `- Full plan digest: \`${repairHandoff.planDigest}\``,
          `- Authorization eligibility: **${repairHandoff.eligible ? "eligible" : "blocked"}**`,
          ...(repairHandoff.blockedReasons.length > 0 ? repairHandoff.blockedReasons.map((reason) => `  - ${reason}`) : []),
          "- This milestone records explicit authorization only; it does not launch Tirion."
        ]
      : []),
    "",
    "## Run history",
    "",
    `- Processes that worked on this run: ${history.processes} (${history.resumes} resumed from a checkpoint)`,
    `- Stages re-executed after an interruption or failure: ${history.reexecutedStages.length > 0 ? history.reexecutedStages.join(", ") : "none"}`,
    ...describeInvestigatorHistory(history),
    "",
    "## Needs your attention",
    "",
    outcome === "fix_plan_verified"
      ? repairHandoff?.eligible
        ? `- Review the handoff, then authorize it with \`node src/cli.ts --authorize-repair ${repairHandoff.planDigest} --run-id ${runId}\`. This records approval only; no worker is launched.`
        : "- A human must review the plan; no repair worker is launched."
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
    ...(repairHandoff ? { repairHandoff } : {}),
    ...(sonar ? { sonar } : {}),
    ...(localization ? { localization } : {}),
    markdownPath,
    markdown: lines.join("\n")
  };
}
