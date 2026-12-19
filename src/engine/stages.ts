import { readFileSync } from "node:fs";
import { StageError } from "./errors.ts";
import { parseFailedCiRun } from "./guards.ts";
import type {
  Classification,
  Evidence,
  FailedCiRun,
  FailureCategory,
  MorningReport,
  RepairPlan,
  ReportOutcome,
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
  return parseFailedCiRun(stage, parsed, "FIXTURE_INVALID_SCHEMA");
}

// Precedence order: the first category with any match wins. Infrastructure comes first because a failure
// caused by the platform must never lead to a code change.
const RULES: readonly { category: Exclude<FailureCategory, "unknown">; patterns: readonly RegExp[] }[] = [
  {
    category: "infrastructure",
    patterns: [
      /runner has received a shutdown signal/i,
      /\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b/,
      /\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out)\b/i,
      /No space left on device/i,
      /GitHub Actions.*(?:outage|degraded|unavailable)/i
    ]
  },
  {
    category: "dependency",
    patterns: [
      /npm (?:ERR!|error) code (?:ERESOLVE|E404|ETARGET|EINTEGRITY)/i,
      /\bERESOLVE\b/,
      /404 Not Found - GET https?:\/\/registry\./i,
      /package-lock\.json.*(?:not in sync|out of date)/i
    ]
  },
  { category: "type-check", patterns: [/\berror TS\d{4}\b/] },
  {
    category: "lint",
    patterns: [
      /✖ \d+ problems?/,
      /@typescript-eslint\/[\w-]+/,
      /^\s*\d+:\d+\s+(?:error|warning)\s+/,
      /\beslint\b.*\b(?:error|failed)\b/i
    ]
  },
  {
    category: "test",
    patterns: [
      /^\s*(?:FAIL|not ok)\b/,
      /^\s*✖\s+(?!\d+ problems?)/,
      /\b\d+ (?:failing|failed)\b/i,
      /\bAssertionError\b/,
      /Tests?:\s+\d+ failed/i
    ]
  }
];

const FILE_TOKEN = /(?:^|[\s'"(])((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.(?:ts|tsx|js|jsx|mjs|cjs|json|ya?ml|sql))(?=[(:\s'")]|$)/g;
const MAX_EVIDENCE = 5;

/** Stage 2: investigate the log and classify the failure. */
export function classifyFailure(failure: FailedCiRun): Classification {
  const log = failure.failedJob.log;
  const matches = new Map<FailureCategory, Evidence[]>();
  log.forEach((text, index) => {
    for (const rule of RULES) {
      if (rule.patterns.some((pattern) => pattern.test(text))) {
        const list = matches.get(rule.category) ?? [];
        list.push({ line: index + 1, text });
        matches.set(rule.category, list);
      }
    }
  });

  const candidates = RULES.filter((rule) => matches.has(rule.category)).map((rule) => ({
    category: rule.category as FailureCategory,
    matches: matches.get(rule.category)?.length ?? 0
  }));
  const winner = candidates[0];

  const referencedFiles = new Set<string>();
  for (const text of log) {
    for (const match of text.matchAll(FILE_TOKEN)) {
      const file = (match[1] ?? "").replace(/^\.\//, "");
      if (file !== "" && !file.startsWith("node_modules/")) referencedFiles.add(file);
    }
  }
  const errorCodes = [...new Set(log.flatMap((text) => [...text.matchAll(/\berror (TS\d{4})\b/g)].map((m) => m[1] ?? "")))].filter(
    (code) => code !== ""
  );

  if (winner === undefined) {
    return {
      category: "unknown",
      confidence: "low",
      rationale: "No known failure signature matched the job log.",
      evidence: [],
      errorCodes: [],
      referencedFiles: [...referencedFiles],
      candidates: []
    };
  }

  const ambiguous = candidates.length > 1;
  return {
    category: winner.category,
    confidence: ambiguous ? "low" : "high",
    rationale: ambiguous
      ? `Signatures for ${candidates.map((c) => c.category).join(", ")} all matched; ${winner.category} has the highest precedence but the cause is ambiguous.`
      : `Only ${winner.category} signatures matched (${winner.matches} log lines).`,
    evidence: (matches.get(winner.category) ?? []).slice(0, MAX_EVIDENCE),
    errorCodes,
    referencedFiles: [...referencedFiles],
    candidates
  };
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

type Decision = Pick<RepairPlan, "action" | "risk" | "policyRule" | "safetyRationale">;

function decidePolicy(classification: Classification, expectedFiles: readonly string[]): Decision {
  if (classification.category === "unknown" || classification.confidence === "low") {
    return {
      action: "escalate",
      risk: "unknown",
      policyRule: "uncertain-failure",
      safetyRationale: "The failure is unknown or ambiguous, so Redline reports uncertainty instead of guessing at a fix."
    };
  }
  if (classification.category === "infrastructure") {
    return {
      action: "report_only",
      risk: "low",
      policyRule: "infrastructure-never-modify-code",
      safetyRationale: "The failure matches CI platform signatures; changing application code cannot fix it and could hide the real problem."
    };
  }
  if (classification.category === "dependency") {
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
  switch (classification.category) {
    case "lint":
      return {
        action: "attempt_fix",
        risk: "low",
        policyRule: "lint-auto-fix",
        safetyRationale: "Lint fixes are mechanical and limited to files this pull request already changes."
      };
    case "type-check":
      return {
        action: "attempt_fix",
        risk: "medium",
        policyRule: "type-error-fix",
        safetyRationale: "A deterministic compile error in files this pull request changed; attempted with extra verification."
      };
    default:
      return {
        action: "attempt_fix",
        risk: "medium",
        policyRule: "test-fix-with-reproduction",
        safetyRationale: "A test failure in files this pull request changed; the failure must be reproduced before any repair."
      };
  }
}

const VERIFICATION_BY_CATEGORY: Record<FailureCategory, readonly string[]> = {
  lint: ["Linter passes on changed files", "Type check passes", "Full test suite passes"],
  "type-check": ["tsc --noEmit passes", "Full test suite passes", "SonarQube quality gate compared with baseline"],
  test: ["Failure reproduced before the fix", "Affected tests pass repeatedly", "Full test suite passes", "SonarQube quality gate compared with baseline"],
  dependency: [],
  infrastructure: [],
  unknown: []
};

function describeRootCause(failure: FailedCiRun, classification: Classification, expectedFiles: readonly string[]): string {
  const where = expectedFiles.length > 0 ? ` in ${expectedFiles.join(", ")}` : "";
  const codes = classification.errorCodes.length > 0 ? ` (${classification.errorCodes.join(", ")})` : "";
  switch (classification.category) {
    case "type-check":
      return `Type errors${codes}${where}, in code changed by PR #${failure.pullRequest.number}.`;
    case "lint":
      return `Lint violations${where}, in code changed by PR #${failure.pullRequest.number}.`;
    case "test":
      return `Failing tests${where}, possibly caused by PR #${failure.pullRequest.number}; not yet reproduced.`;
    case "dependency":
      return "Dependency resolution failed; the cause is outside application source.";
    case "infrastructure":
      return "The CI platform or its network failed; the code under test was not at fault.";
    default:
      return "Unknown: no known failure signature matched.";
  }
}

/** Stage 3: turn the diagnosis into a structured, policy-checked repair plan. */
export function planRepair(failure: FailedCiRun, classification: Classification): RepairPlan {
  const changed = new Set(failure.changedFiles);
  const expectedFiles =
    classification.category === "infrastructure" || classification.category === "unknown"
      ? []
      : classification.referencedFiles.filter((file) => changed.has(file));
  const decision = decidePolicy(classification, expectedFiles);
  const attempt = decision.action === "attempt_fix";
  return {
    category: classification.category,
    ...decision,
    summary: attempt
      ? `Attempt a ${decision.risk}-risk ${classification.category} fix limited to ${expectedFiles.join(", ")}.`
      : decision.action === "report_only"
        ? "Make no code change; report the failure as an infrastructure problem."
        : "Make no code change; escalate to a human with the evidence gathered.",
    suspectedRootCause: describeRootCause(failure, classification, expectedFiles),
    expectedFiles,
    evidence: classification.evidence,
    requiredVerification: attempt ? [...VERIFICATION_BY_CATEGORY[classification.category]] : []
  };
}

/** Stage 4: dry-run verification of the plan. No code exists to test yet, so this checks the plan's integrity. */
export function verifyPlan(failure: FailedCiRun, classification: Classification, plan: RepairPlan): VerificationResult {
  const log = failure.failedJob.log;
  const check = (name: string, passed: boolean, detail: string): VerificationCheck => ({ name, passed, detail });
  const changed = new Set(failure.changedFiles);
  const attempt = plan.action === "attempt_fix";

  const mismatched = plan.evidence.filter((item) => log[item.line - 1] !== item.text);
  const outsideScope = plan.expectedFiles.filter((file) => !changed.has(file));
  const classified = new Set(classification.evidence.map((item) => `${item.line}:${item.text}`));
  const unclassified = plan.evidence.filter((item) => !classified.has(`${item.line}:${item.text}`));

  const checks: VerificationCheck[] = [
    check(
      "evidence-present",
      plan.category === "unknown" || plan.evidence.length > 0,
      plan.evidence.length > 0 ? `${plan.evidence.length} evidence lines cited` : "no evidence cited"
    ),
    check(
      "evidence-matches-log",
      mismatched.length === 0,
      mismatched.length === 0 ? "every cited line appears verbatim in the job log" : `lines not found in the log: ${mismatched.map((m) => m.line).join(", ")}`
    ),
    check(
      "plan-matches-classification",
      plan.category === classification.category && unclassified.length === 0,
      plan.category === classification.category ? "plan category and evidence agree with the classification" : `plan says ${plan.category}, classification says ${classification.category}`
    ),
    check(
      "scope-within-pull-request",
      outsideScope.length === 0 && (!attempt || plan.expectedFiles.length > 0),
      outsideScope.length === 0 ? `${plan.expectedFiles.length} expected files, all changed by the pull request` : `outside the pull request: ${outsideScope.join(", ")}`
    ),
    check(
      "trust-boundary",
      !(attempt && (plan.risk === "high" || plan.risk === "unknown")) &&
        !(plan.category === "infrastructure" && (attempt || plan.expectedFiles.length > 0)) &&
        !(attempt && plan.expectedFiles.some(isProtectedPath)),
      `action ${plan.action} is permitted for ${plan.risk} risk (${plan.policyRule})`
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

/** Stage 5: build the morning handover. The caller persists it. */
export function buildMorningReport(input: {
  runId: string;
  failure: FailedCiRun;
  classification: Classification;
  plan: RepairPlan;
  verification: VerificationResult;
  history: RunHistory;
  markdownPath: string;
  now: Date;
}): MorningReport {
  const { runId, failure, classification, plan, verification, history, markdownPath, now } = input;
  const outcome = outcomeOf(plan, verification);
  const pr = failure.pullRequest;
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
    `> Engine spike: the incident below is **${failure.source}**. No GitHub API calls, Tirion changes or SonarQube analysis were made.`,
    "",
    `**${HEADLINES[outcome]}**`,
    "",
    "| Failures investigated | Plans verified | Escalated |",
    "|---|---|---|",
    `| ${counts.failuresInvestigated} | ${counts.plansVerified} | ${counts.escalated} |`,
    "",
    "## Incident",
    "",
    `- Repository: ${failure.repository}`,
    `- Pull request: [#${pr.number} ${pr.title}](${pr.url}) by ${pr.author}`,
    `- Workflow: [${failure.workflow.name} / ${failure.failedJob.name}](${failure.workflow.runUrl}), step "${failure.failedJob.failedStep}" (\`${failure.failedJob.command}\`)`,
    "",
    "## Diagnosis",
    "",
    `- Category: **${classification.category}** (confidence: ${classification.confidence})`,
    `- ${classification.rationale}`,
    `- Suspected root cause: ${plan.suspectedRootCause}`,
    "",
    "Evidence from the job log:",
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
    "",
    "## Needs your attention",
    "",
    outcome === "fix_plan_verified" ? "- Approve the plan so the coding worker can attempt it (not implemented in this spike)." : "- A human decision is required; see the diagnosis above.",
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
