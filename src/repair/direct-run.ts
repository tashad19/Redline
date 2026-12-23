import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { writeFileAtomic } from "../engine/fs-util.ts";
import { loadCheckpoint } from "../engine/checkpoint-store.ts";
import { pathWithin } from "../engine/safe-path.ts";
import type { Evidence, FailedCiRun, Investigation, RepairPlan, RiskLevel } from "../engine/types.ts";
import type { Localization } from "../localize/types.ts";
import { describeLocalization } from "../localize/report.ts";
import { describeSonar } from "../sonar/report.ts";
import type { SonarIntelligence } from "../sonar/types.ts";
import { checkEnvironment, npmInvocation, readTail, runProcess, type ProcessOutcome } from "./exec.ts";
import { git, gitText } from "./git.ts";
import { readCheckpointContext, readRepairAuthorization, readVerifiedRepairHandoff, repairAuthorizationPath, repairHandoffPath, RepairHandoffError } from "./handoff.ts";
import { buildWorkerLaunch, resultRejections, type LaunchSpec } from "./launch.ts";
import { authorizeScope, DEFAULT_SCOPE_LIMITS, type ApprovedScope, type ScopeLimits } from "./policy.ts";
import { assessCompletion, assessGuardAudit, assessJsonl, assessResultFile } from "./run-evidence.ts";
import { buildHooksConfig, buildTirionSettings, extractProviderSettings, guardScriptPath, verifyHooksConfig, verifyTirionSettings, WORKER_MODEL, WORKER_PROVIDER } from "./settings.ts";
import { captureBaseline, validateWorktree, type ValidationResult } from "./validator.ts";
import { canonicalJson, sha256Hex } from "./util.ts";

export const PROPOSAL_FORMAT = "redline-repair-proposal";
const MAX_DIFF_CHARS = 200_000;

export type CheckSpec = { name: string; command: string; args: string[] };
/** The same three steps the target's CI runs, in the same order. */
export const DEFAULT_CHECKS: readonly CheckSpec[] = [
  { name: "lint", command: "npm run lint", args: ["run", "lint"] },
  { name: "typecheck", command: "npm run typecheck", args: ["run", "typecheck"] },
  { name: "test", command: "npm test", args: ["test"] }
];

export type CheckResult = {
  name: string;
  command: string;
  status: "passed" | "failed" | "timed_out" | "error" | "not_run";
  exitCode: number | null;
  durationMs: number | null;
  startedAt: string | null;
  outputTail: string;
  outputTruncated: boolean;
  logPath: string | null;
  note: string | null;
};

export type RepairStatus = "not_started" | "not_reproduced" | "worker_failed" | "worker_unsuccessful" | "no_changes" | "scope_violation" | "changes_captured" | "error";
export type ProposalReadiness = "ready_for_review" | "needs_attention" | "no_repair";

export type WorkerReport = {
  launched: boolean;
  provider: string;
  model: string;
  command: string | null;
  sessionId: string | null;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number | null;
  outcomeStatus: string | null;
  toolCalls: number | null;
  configuredModel: string | null;
  effectiveModel: string | null;
  providerRequests: number | null;
  guard: { guarded: boolean; preToolUse: number; allowed: number; denied: number; problems: string[] } | null;
  evidenceProblems: string[];
  /** True only when Tirion exited 0, was not killed, its result file and event stream agree and report outcome "completed", and the evidence has no problems. */
  successful: boolean;
  stderrTail: string;
  launchDigest: string | null;
};

export type RepairProposal = {
  format: typeof PROPOSAL_FORMAT;
  version: 1;
  generatedAt: string;
  runId: string;
  repairId: string;
  planDigest: string;
  readiness: ProposalReadiness;
  headline: string;
  ci: {
    repository: string;
    workflow: string;
    runId: number;
    runUrl: string;
    attempt: number;
    job: string;
    failedStep: string | null;
    command: string | null;
    commit: string;
    branch: string | null;
    pullRequest: { number: number; title: string; url: string } | null;
  };
  failureSummary: string;
  diagnosis: {
    category: string;
    confidence: number;
    rootCause: string;
    evidence: Evidence[];
    recommendedAction: string;
    investigator: { agent: string; provider: string; model: string | null; kind: string };
  };
  implicated: { files: string[]; functions: string[]; functionsSource: string; localization: string[] };
  plan: { action: string; risk: RiskLevel; rule: string; summary: string; expectedFiles: string[]; requiredVerification: string[]; safetyRationale: string };
  repair: {
    status: RepairStatus;
    reasons: string[];
    steps: { name: string; status: "ok" | "failed" | "skipped"; detail: string }[];
    isolation: string[];
    worker: WorkerReport;
    changedFiles: { path: string; additions: number | null; deletions: number | null }[];
    diff: string;
    diffTruncated: boolean;
    diffSha256: string | null;
    patchPath: string | null;
    validation: { status: ValidationResult["status"]; violations: { kind: string; path: string | null; detail: string }[]; incomplete: string[] } | null;
    authoritativeRepository: { path: string; unchanged: boolean; before: RepoFingerprint; after: RepoFingerprint } | null;
    workspace: { attemptDir: string; worktree: string; baseCommit: string | null } | null;
  };
  tests: { before: CheckResult[]; after: CheckResult[]; reproduced: boolean | null; summary: string };
  sonar: {
    status: string;
    projectKey: string | null;
    host: string | null;
    fetchedAt: string | null;
    analysisKind: "pull_request" | "branch" | "main_baseline" | "none";
    analysisOfFailingCommit: boolean;
    analysisOfRepair: false;
    statement: string;
    lines: string[];
  };
  risk: { planned: RiskLevel; classification: RiskLevel; reasons: string[]; escalation: string[] };
  approval: { required: true; state: "pending"; note: string };
};

export type RepoFingerprint = { head: string; status: string; refs: string };

export type DirectRepairOptions = {
  runDir: string;
  runId: string;
  /** The authoritative local clone. It is only ever read; the worker never sees it. */
  repoPath: string;
  tirionPath: string;
  userSettingsPath: string;
  parentEnv?: NodeJS.ProcessEnv;
  deadlineSeconds?: number;
  maxModelRequests?: number;
  checks?: readonly CheckSpec[];
  scopeLimits?: Partial<ScopeLimits>;
  checkTimeoutMs?: number;
  now?: () => Date;
  log?: (message: string) => void;
  /** Test seam only. The real run always starts the configured Tirion executable. */
  runWorker?: (spec: LaunchSpec, timeoutMs: number) => Promise<ProcessOutcome>;
};

export type DirectRepairResult = { proposal: RepairProposal; proposalPath: string; attemptDir: string };

export class DirectRepairError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectRepairError";
  }
}

const sha256File = (text: string): string => createHash("sha256").update(text).digest("hex");
const RISK_ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, unknown: 3 };

export function repairAttemptsDir(runDir: string): string {
  return pathWithin(runDir, join(runDir, "repair", "attempts"));
}

export function latestAttemptPointer(runDir: string): string {
  return pathWithin(runDir, join(runDir, "repair", "latest-attempt.json"));
}

export function fingerprintRepository(repo: string): RepoFingerprint {
  return {
    head: gitText(repo, ["rev-parse", "HEAD"]).trim(),
    status: sha256Hex(git(repo, ["status", "--porcelain=v2", "-z", "--untracked-files=all"])),
    refs: sha256Hex(git(repo, ["for-each-ref", "--format=%(refname) %(objectname)"]))
  };
}

function normalizeRemote(url: string): string | null {
  const match = /github\.com[:/]+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return match === null ? null : (match[1] as string).toLowerCase();
}

/** Function context git prints after each hunk header. It names the enclosing function when git can tell. */
export function functionsFromDiff(diff: string): string[] {
  const found = new Set<string>();
  for (const line of diff.split("\n")) {
    const match = /^@@ [^@]*@@ ?(.+)$/.exec(line.replace(/\r$/, ""));
    if (match !== null && (match[1] as string).trim() !== "") found.add((match[1] as string).trim().slice(0, 160));
  }
  return [...found];
}

export function buildWorkOrder(input: { failure: FailedCiRun; investigation: Investigation; plan: RepairPlan; localization: Localization | undefined; scope: ApprovedScope }): string {
  const { failure, investigation, plan, scope } = input;
  const files = scope.editable.join(", ");
  const evidence = plan.evidence.slice(0, 12).map((item) => `  L${item.line}: ${item.text.slice(0, 300)}`).join("\n");
  const verification = plan.requiredVerification.map((item) => `  - ${item}`).join("\n");
  const npmWord = process.platform === "win32" ? "npm.cmd" : "npm";
  return [
    "You are repairing a failing CI check in a disposable copy of a repository. Make the smallest correct change to production source code.",
    "",
    "THE FAILURE",
    `Repository: ${failure.repository} at commit ${failure.commit.sha}${failure.commit.branch === null ? "" : ` (branch ${failure.commit.branch})`}`,
    `Workflow job: ${failure.failedJob.name}; failing step: ${failure.failedJob.failedStep ?? "unknown"}; command: ${failure.failedJob.command ?? "unknown"}`,
    "",
    "DIAGNOSIS (from an automated investigator; verify it against the code before relying on it)",
    `Category: ${plan.category}`,
    `Suspected root cause: ${plan.suspectedRootCause}`,
    "Evidence lines taken from the CI log:",
    evidence,
    "",
    "WHAT YOU MAY CHANGE",
    `You may edit ONLY these files: ${files}.`,
    "You must not edit tests, snapshots, configuration, package files, CI files or anything else, and you must not create, delete or rename files.",
    "The tests describe the intended behaviour. Read the failing test first, then fix the production code so the test passes. Do not weaken, skip or special-case the tests.",
    "",
    "HOW TO WORK",
    "- Read the failing test and the file you may edit, then make a minimal fix.",
    `- Verify with \`${npmWord} test\` (you may also run \`${npmWord} run typecheck\` and \`${npmWord} run lint\`). Only those commands, and \`git diff\`/\`git status\`, are permitted in the shell.`,
    ...(npmWord === "npm.cmd" ? ["- On this Windows host the shell blocks the `npm` script shim (AuthorizationManager error); always type `npm.cmd`, never plain `npm`. `npm.cmd test` is the same test command."] : []),
    "- Run exactly one command per shell call: no `;`, `&&`, pipes or redirects, and do not set a working directory (you are already in the repository root). Any other form is refused and ends your run. To review your change use the read tools or `git diff`, never a combined command.",
    "- You have no network access and no credentials. Do not try to install packages.",
    "- Keep the change small (a few lines). Preserve the existing code style and behaviour for inputs the tests do not cover.",
    "",
    "REQUIRED VERIFICATION BEFORE ANY HUMAN MERGES THIS",
    verification,
    "",
    `When you finish, reply with a short summary: what the defect was, what you changed, and the result of \`${npmWord} test\`. Do not claim a test passed unless you ran it and saw it pass.`
  ].join("\n");
}

type Step = RepairProposal["repair"]["steps"][number];

/**
 * Byproducts of running the tools themselves, not worker changes: the test runner's caches under node_modules (git-ignored) and the
 * empty `.agents`/`.tirion` directories Tirion creates in its working directory. A file inside those two directories is NOT tolerated.
 */
export function isToolArtifact(path: string, kind: string): boolean {
  if (kind !== "file" && kind !== "dir") return false;
  if (/^node_modules\/(\.vite|\.vitest-cache|\.cache)(\/|$)/.test(path)) return true;
  return kind === "dir" && (path === ".agents" || path === ".tirion");
}

function emptyWorker(): WorkerReport {
  return {
    launched: false, provider: WORKER_PROVIDER, model: WORKER_MODEL, command: null, sessionId: null, exitCode: null, timedOut: false, durationMs: null,
    outcomeStatus: null, toolCalls: null, configuredModel: null, effectiveModel: null, providerRequests: null, guard: null, evidenceProblems: [], successful: false, stderrTail: "", launchDigest: null
  };
}

function notRun(spec: CheckSpec, note: string): CheckResult {
  return { name: spec.name, command: spec.command, status: "not_run", exitCode: null, durationMs: null, startedAt: null, outputTail: "", outputTruncated: false, logPath: null, note };
}

async function runChecks(specs: readonly CheckSpec[], worktree: string, logDir: string, prefix: string, env: Record<string, string>, timeoutMs: number): Promise<CheckResult[]> {
  mkdirSync(logDir, { recursive: true });
  const results: CheckResult[] = [];
  for (const spec of specs) {
    const logPath = join(logDir, `${prefix}-${spec.name}.log`);
    const invocation = npmInvocation(spec.args);
    const outcome = await runProcess({ file: invocation.file, args: invocation.args, cwd: worktree, env, timeoutMs, stdoutPath: logPath });
    const tail = readTail(logPath);
    const status: CheckResult["status"] = outcome.timedOut ? "timed_out" : outcome.error !== null ? "error" : outcome.exitCode === 0 ? "passed" : "failed";
    results.push({
      name: spec.name, command: spec.command, status, exitCode: outcome.exitCode, durationMs: outcome.durationMs, startedAt: outcome.startedAt,
      outputTail: tail.text, outputTruncated: tail.truncated, logPath, note: outcome.error
    });
  }
  return results;
}

function sonarBlock(sonar: SonarIntelligence, notes: readonly string[]): RepairProposal["sonar"] {
  const analysis = sonar.analysis;
  const kind: RepairProposal["sonar"]["analysisKind"] = analysis === null ? "none" : analysis.scope === "pull_request" ? "pull_request" : analysis.scope === "branch" ? "branch" : "main_baseline";
  const exact = analysis !== null && analysis.scope !== "baseline_main" && analysis.commitMatch === "exact";
  let statement: string;
  if (analysis === null) statement = "No SonarQube analysis data is available for this failure.";
  else if (kind === "main_baseline") statement = `MAIN-BRANCH BASELINE ONLY (branch ${analysis.branch ?? "main"}, commit ${analysis.commitSha ?? "unknown"}). This is not a pull-request analysis and says nothing about this change or this repair.`;
  else if (kind === "branch") statement = `Branch analysis of ${analysis.branch ?? "a branch"}${exact ? " at the failing commit" : " (not the failing commit)"}. It predates the repair.`;
  else statement = `Pull-request analysis of PR ${analysis.pullRequest ?? "?"}${exact ? " at the failing commit" : " (not the failing commit)"}. It predates the repair.`;
  statement += " Redline has NOT run a SonarQube analysis of the repaired code; the quality gate for the repair is unverified.";
  return { status: sonar.status, projectKey: sonar.projectKey, host: sonar.host, fetchedAt: sonar.fetchedAt, analysisKind: kind, analysisOfFailingCommit: exact, analysisOfRepair: false, statement, lines: describeSonar(sonar, notes) };
}

function checksSummary(before: CheckResult[], after: CheckResult[]): string {
  const part = (label: string, list: CheckResult[]): string => (list.length === 0 ? `${label}: not run` : `${label}: ${list.map((c) => `${c.name} ${c.status}${c.exitCode === null ? "" : ` (exit ${c.exitCode})`}`).join(", ")}`);
  return `${part("before the repair", before)}; ${part("after the repair", after)}`;
}

/**
 * One end-to-end repair attempt on a verified, authorized plan: a disposable clone at the failing commit, the real Tirion
 * executable (pinned provider and model, scrubbed environment, guard hooks), the worker's actual diff, independent checks, and
 * an honest proposal. It never writes to the authoritative repository, never commits, pushes or merges, and always returns a
 * proposal, including when the repair fails.
 */
export async function runDirectRepair(options: DirectRepairOptions): Promise<DirectRepairResult> {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => undefined);
  const parentEnv = options.parentEnv ?? process.env;
  const checks = options.checks ?? DEFAULT_CHECKS;
  const checkTimeoutMs = options.checkTimeoutMs ?? 300_000;

  // Preconditions: a verified handoff, a recorded human authorization for exactly that plan, and a finished checkpoint behind both.
  const handoffPath = repairHandoffPath(options.runDir);
  const handoff = readVerifiedRepairHandoff(handoffPath);
  const authorization = readRepairAuthorization(repairAuthorizationPath(handoffPath));
  if (authorization.planDigest !== handoff.planDigest || authorization.handoffDigest !== handoff.contentDigest || authorization.runId !== handoff.runId) {
    throw new RepairHandoffError("the recorded authorization is not for this handoff");
  }
  if (handoff.eligibilityProblems.length > 0) throw new DirectRepairError(`the plan is not eligible for a worker: ${handoff.eligibilityProblems.join("; ")}`);
  const saved = loadCheckpoint(options.runDir, options.runId);
  if (saved === undefined) throw new DirectRepairError(`run ${options.runId} has no checkpoint`);
  const context = readCheckpointContext(saved.checkpoint);
  if (canonicalJson(context.plan) !== canonicalJson(handoff.plan)) throw new DirectRepairError("the checkpoint plan no longer matches the authorized handoff");
  const { failure, investigation, plan, sonar, localization } = context;
  const scope = authorizeScope(plan.expectedFiles, options.scopeLimits ?? DEFAULT_SCOPE_LIMITS);

  const repairId = authorization.repairId;
  const stamp = now().toISOString().replace(/[-:.]/g, "").replace("T", "-").slice(0, 15);
  const attemptName = `${stamp}-${randomBytes(3).toString("hex")}`;
  const attemptsDir = repairAttemptsDir(options.runDir);
  mkdirSync(attemptsDir, { recursive: true });
  const attemptDir = pathWithin(attemptsDir, join(attemptsDir, attemptName));
  mkdirSync(attemptDir);
  const worktree = join(attemptDir, "worktree");
  const workerDir = join(attemptDir, "worker");
  const logDir = join(attemptDir, "logs");
  mkdirSync(workerDir);
  mkdirSync(logDir);

  const steps: Step[] = [];
  const reasons: string[] = [];
  const step = (name: string, status: Step["status"], detail: string): void => {
    steps.push({ name, status, detail });
    log(`${status === "ok" ? "ok" : status === "failed" ? "FAILED" : "skipped"}: ${name} - ${detail}`);
  };

  let status: RepairStatus = "not_started";
  let worker = emptyWorker();
  /** Why the worker run does not count as a successful completion; empty only for a clean, fully evidenced success. */
  let workerFailureReasons: string[] = [];
  /** Affirmative evidence that the run failed (non-zero exit, kill, error, or a result that is not a success), as opposed to merely missing evidence. */
  let workerFailedOutright = false;
  let diff = "";
  let diffTruncated = false;
  let diffSha: string | null = null;
  let patchPath: string | null = null;
  let changedFiles: RepairProposal["repair"]["changedFiles"] = [];
  let validation: ValidationResult | null = null;
  let before: CheckResult[] = [];
  let after: CheckResult[] = [];
  let reproduced: boolean | null = null;
  let baseCommit: string | null = null;
  let fingerprintBefore: RepoFingerprint | null = null;
  let fingerprintAfter: RepoFingerprint | null = null;
  const repoPath = realpathSync.native(resolve(options.repoPath));
  const checkEnv = checkEnvironment(parentEnv);

  try {
    // 1. Authoritative repository: identity, the failing commit, and a fingerprint to prove it is unchanged afterwards.
    const origin = normalizeRemote(gitText(repoPath, ["remote", "get-url", "origin"]));
    if (origin !== failure.repository.toLowerCase()) throw new DirectRepairError(`the repository at ${repoPath} has origin ${origin ?? "(unparseable)"}, not ${failure.repository}`);
    try {
      git(repoPath, ["cat-file", "-e", `${failure.commit.sha}^{commit}`]);
    } catch {
      throw new DirectRepairError(`commit ${failure.commit.sha} is not in ${repoPath}; fetch it there first (Redline does not fetch into the authoritative repository)`);
    }
    fingerprintBefore = fingerprintRepository(repoPath);
    step("authoritative repository", "ok", `${repoPath} at ${fingerprintBefore.head.slice(0, 12)}; failing commit ${failure.commit.sha.slice(0, 12)} present`);

    // 2. Disposable clone at the failing commit, with no remote, so the worker cannot fetch or push anything.
    // No `git clone`: its local transport starts a shell helper. Borrow the source's objects through `alternates` (read-only), check
    // out the failing commit, then copy every object into the clone and drop the link, so the clone stands alone with no remote.
    mkdirSync(worktree, { recursive: true });
    git(worktree, ["init", "--quiet"]);
    const sourceObjects = gitText(repoPath, ["rev-parse", "--absolute-git-dir"]).trim().replace(/\\/g, "/") + "/objects";
    const alternates = join(worktree, ".git", "objects", "info", "alternates");
    writeFileSync(alternates, `${sourceObjects}\n`);
    git(worktree, ["checkout", "--quiet", "--detach", failure.commit.sha], { timeoutMs: 120_000 });
    git(worktree, ["repack", "-a", "-d", "-q"], { timeoutMs: 120_000 });
    rmSync(alternates);
    git(worktree, ["fsck", "--connectivity-only", "--no-dangling"], { timeoutMs: 120_000 });    baseCommit = gitText(worktree, ["rev-parse", "HEAD"]).trim();
    if (baseCommit !== failure.commit.sha) throw new DirectRepairError(`the clone is at ${baseCommit}, not the failing commit`);
    const modules = join(repoPath, "node_modules");
    if (existsSync(modules)) {
      // Beside the worktree, not inside it: Node and npm find it by walking up, and it stays out of the worktree's tree snapshot.
      cpSync(modules, join(attemptDir, "node_modules"), { recursive: true, verbatimSymlinks: true });
    }
    step("disposable clone", "ok", `${worktree} at ${baseCommit.slice(0, 12)}, remote removed${existsSync(modules) ? ", dependencies copied beside it" : ", no node_modules to copy"}`);

    // 3. Reproduce the failure before any repair.
    before = await runChecks(checks, worktree, logDir, "before", checkEnv, checkTimeoutMs);
    const failingStep = before.find((check) => check.name === "test");
    reproduced = failingStep === undefined ? null : failingStep.status === "failed";
    step("reproduction", reproduced === true ? "ok" : "failed", reproduced === true ? "npm test fails on the unmodified clone, as in CI" : `npm test did not fail on the unmodified clone (${failingStep?.status ?? "not run"})`);
    if (reproduced !== true) {
      status = "not_reproduced";
      reasons.push("the CI failure did not reproduce locally, so no repair was attempted");
    } else {
      // 4. Settings, hooks and the launch spec (pinned provider and model, scrubbed environment).
      const baseline = captureBaseline({ worktree, scope });
      const provider = extractProviderSettings(readFileSync(options.userSettingsPath, "utf8"));
      const settingsText = buildTirionSettings({ provider, editable: scope.editable });
      const settingsProblems = verifyTirionSettings(settingsText, { editable: scope.editable });
      if (settingsProblems.length > 0) throw new DirectRepairError(`generated Tirion settings failed verification: ${settingsProblems.join("; ")}`);
      const nonce = randomBytes(16).toString("hex");
      const auditPath = join(workerDir, "guard-audit.jsonl");
      const hooks = buildHooksConfig({ nodePath: process.execPath, guardScript: guardScriptPath(), root: baseline.worktree, editable: scope.editable, auditPath, nonce });
      const hookProblems = verifyHooksConfig(hooks);
      if (hookProblems.length > 0) throw new DirectRepairError(`generated hooks config failed verification: ${hookProblems.join("; ")}`);
      const settingsFile = join(workerDir, "tirion-settings.toml");
      const hooksFile = join(workerDir, "hooks.json");
      writeFileSync(settingsFile, settingsText);
      writeFileSync(hooksFile, JSON.stringify(hooks, null, 2));
      const resultFile = join(workerDir, "result.json");
      const jsonlFile = join(workerDir, "events.jsonl");
      const stderrFile = join(workerDir, "stderr.txt");
      const deadlineSeconds = options.deadlineSeconds ?? 900;
      const spec = buildWorkerLaunch({
        tirionPath: options.tirionPath, worktree: baseline.worktree, sessionAlias: `redline-${attemptName}`, storageDir: join(workerDir, "sessions"), resultFile, jsonlFile, stderrFile,
        settingsFile, hooksFile, deadlineSeconds, maxModelRequests: options.maxModelRequests ?? 60, parentEnv,
        workOrder: buildWorkOrder({ failure, investigation, plan, localization, scope })
      });
      step("worker launch spec", "ok", `Tirion ${WORKER_PROVIDER}/${WORKER_MODEL}, ${spec.args.length} args, ${Object.keys(spec.env).length} environment variables, digest ${spec.digest.slice(0, 12)}`);

      // 5. Run the real worker.
      worker = { ...worker, launched: true, command: [spec.command, ...spec.args.filter((arg) => arg !== "-")].join(" ").slice(0, 600), launchDigest: spec.digest };
      const timeoutMs = (deadlineSeconds + 90) * 1000;
      const outcome = options.runWorker !== undefined
        ? await options.runWorker(spec, timeoutMs)
        : await runProcess({ file: spec.command, args: spec.args, cwd: spec.options.cwd, env: spec.env, stdin: spec.stdin, timeoutMs, stdoutPath: spec.stdoutFile, stderrPath: spec.stderrFile });
      const resultAssessment = assessResultFile(resultFile);
      const jsonl = assessJsonl(jsonlFile);
      const completion = assessCompletion({ exitStatus: outcome.exitCode, result: resultAssessment, jsonl });
      const audit = assessGuardAudit({ path: auditPath, nonce, expectedToolCalls: resultAssessment.state === "ok" ? resultAssessment.result.toolCalls : null });
      const evidenceProblems = [...completion.problems, ...audit.problems, ...(resultAssessment.state === "ok" ? resultRejections(resultAssessment.result) : [])];
      // A consistent record of a FAILED run is "complete" evidence with no problems, so success must be established on its own.
      const reportedResult = resultAssessment.state === "ok" ? resultAssessment.result : null;
      workerFailureReasons = [];
      if (outcome.timedOut) workerFailureReasons.push("the worker hit its deadline and was killed");
      if (outcome.error !== null) workerFailureReasons.push(`the worker could not run to completion: ${outcome.error}`);
      if (outcome.exitCode !== 0) workerFailureReasons.push(`the worker process exited with ${outcome.exitCode === null ? "no exit status (interrupted)" : `status ${outcome.exitCode}`}, not 0`);
      if (reportedResult === null) workerFailureReasons.push("the worker's result file is missing or unreadable, so its outcome is unknown");
      else if (reportedResult.outcomeStatus !== "completed") workerFailureReasons.push(`the worker's outcome was "${reportedResult.outcomeStatus}"${reportedResult.outcomeReason === null ? "" : ` (${reportedResult.outcomeReason})`}, not "completed"`);
      else if (reportedResult.exitClassification !== "success" || reportedResult.exitCode !== 0) workerFailureReasons.push(`the worker's result reports exit ${reportedResult.exitCode} classified "${reportedResult.exitClassification}"`);
      if (!completion.successful && workerFailureReasons.length === 0) workerFailureReasons.push("the worker's completion evidence does not show success");
      if (evidenceProblems.length > 0) workerFailureReasons.push(`the worker's run evidence has ${evidenceProblems.length} problem(s) (see the worker section)`);
      const workerSucceeded =
        completion.successful && outcome.exitCode === 0 && !outcome.timedOut && outcome.error === null && reportedResult !== null && reportedResult.outcomeStatus === "completed" && evidenceProblems.length === 0;
      if (workerSucceeded) workerFailureReasons = [];
      workerFailedOutright = outcome.timedOut || outcome.error !== null || outcome.exitCode !== 0 || (reportedResult !== null && (reportedResult.outcomeStatus !== "completed" || reportedResult.exitClassification !== "success" || reportedResult.exitCode !== 0));
      let raw: Record<string, unknown> = {};
      try {
        raw = JSON.parse(readFileSync(resultFile, "utf8")) as Record<string, unknown>;
      } catch {
        raw = {};
      }
      const usage = (raw.usage as { session?: { provider_requests?: unknown[] } } | undefined)?.session;
      worker = {
        ...worker,
        sessionId: resultAssessment.state === "ok" ? resultAssessment.result.sessionId : null,
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        durationMs: outcome.durationMs,
        outcomeStatus: resultAssessment.state === "ok" ? resultAssessment.result.outcomeStatus : null,
        toolCalls: resultAssessment.state === "ok" ? resultAssessment.result.toolCalls : null,
        configuredModel: typeof raw.configured_model === "string" ? raw.configured_model : null,
        effectiveModel: typeof raw.effective_model === "string" ? raw.effective_model : null,
        providerRequests: Array.isArray(usage?.provider_requests) ? usage.provider_requests.length : null,
        guard: { guarded: audit.guarded, preToolUse: audit.preToolUse, allowed: audit.allowed, denied: audit.denied, problems: audit.problems },
        evidenceProblems,
        successful: workerSucceeded,        stderrTail: readTail(stderrFile, 4096).text
      };
      step("worker run", outcome.timedOut || outcome.error !== null || outcome.exitCode !== 0 ? "failed" : "ok",
        `exit ${outcome.exitCode ?? "none"}${outcome.timedOut ? ", hit its deadline and was killed" : ""}${outcome.error === null ? "" : `, ${outcome.error}`}; ${evidenceProblems.length} evidence problem(s)`);

      // 6. What the worker actually changed, judged against the baseline.
      validation = validateWorktree({ worktree, baseline, scope, tolerate: isToolArtifact });
      const rawDiff = gitText(worktree, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD"]);
      diffTruncated = rawDiff.length > MAX_DIFF_CHARS;
      diff = diffTruncated ? rawDiff.slice(0, MAX_DIFF_CHARS) : rawDiff;
      diffSha = rawDiff === "" ? null : sha256File(rawDiff);
      const numstat = gitText(worktree, ["diff", "--numstat", "--no-renames", "HEAD"]).split("\n").filter((line) => line !== "");
      changedFiles = numstat.map((line) => {
        const [add, del, path] = line.split("\t");
        return { path: path ?? "?", additions: add === "-" ? null : Number(add), deletions: del === "-" ? null : Number(del) };
      });
      if (rawDiff !== "") {
        patchPath = join(attemptDir, "proposal.patch");
        writeFileSync(patchPath, rawDiff);
      }
      step("capture diff", "ok", `${changedFiles.length} changed file(s); validation ${validation.status}`);
      if (validation.status !== "passed") {
        status = "scope_violation";
        reasons.push(...validation.violations.slice(0, 8).map((v) => `${v.kind}${v.path === undefined ? "" : ` ${v.path}`}: ${v.detail}`), ...validation.incomplete.slice(0, 4), ...workerFailureReasons);
      } else if (validation.noChanges) {
        status = outcome.timedOut || outcome.error !== null || outcome.exitCode !== 0 ? "worker_failed" : "no_changes";
        reasons.push(status === "worker_failed" ? "the worker failed and changed nothing" : "the worker finished but changed no file");
      } else {
        status = workerFailedOutright ? "worker_unsuccessful" : "changes_captured";
        if (workerFailureReasons.length > 0) reasons.push(...workerFailureReasons, "its captured change is preserved for inspection only and cannot be approved");
      }

      // 7. Independent checks on the modified copy, only when a change in scope exists (also after an unsuccessful worker: the results are diagnostic).
      if (status === "changes_captured" || status === "worker_unsuccessful") {
        after = await runChecks(checks, worktree, logDir, "after", checkEnv, checkTimeoutMs);
        const rawAfter = gitText(worktree, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD"]);
        if (rawAfter !== rawDiff) {
          status = "scope_violation";
          reasons.push("running the checks changed the worktree, so the captured diff is not what was tested");
        }
        step("checks on the modified copy", after.every((check) => check.status === "passed") ? "ok" : "failed", after.map((check) => `${check.name} ${check.status}`).join(", "));
      } else {
        after = checks.map((spec) => notRun(spec, `no checks on a modified copy: repair status is ${status}`));
      }
    }
  } catch (error) {
    status = status === "not_started" ? "error" : status;
    reasons.push(`${error instanceof Error ? error.message : String(error)}`);
    step("error", "failed", error instanceof Error ? error.message : String(error));
  } finally {
    try {
      fingerprintAfter = fingerprintRepository(repoPath);
    } catch (error) {
      reasons.push(`could not re-check the authoritative repository: ${(error as Error).message}`);
    }
  }
  if (after.length === 0) after = checks.map((spec) => notRun(spec, `no checks on a modified copy: repair status is ${status}`));

  const repoUnchanged = fingerprintBefore !== null && fingerprintAfter !== null && canonicalJson(fingerprintBefore) === canonicalJson(fingerprintAfter);
  if (fingerprintBefore !== null && !repoUnchanged) reasons.push("THE AUTHORITATIVE REPOSITORY CHANGED DURING THE REPAIR");

  // Risk and escalation: start from the planner's risk and only ever raise it.
  const escalation: string[] = [];
  const riskReasons: string[] = [`planner risk: ${plan.risk} (${plan.policyRule})`];
  let classification: RiskLevel = plan.risk;
  const raise = (level: RiskLevel, why: string): void => {
    riskReasons.push(why);
    if (RISK_ORDER[level] > RISK_ORDER[classification]) classification = level;
  };
  const afterFailed = after.filter((check) => check.status !== "passed");
  if ((status === "changes_captured" || status === "worker_unsuccessful") && afterFailed.length > 0) {
    raise("high", `checks did not pass on the modified copy: ${afterFailed.map((check) => `${check.name} ${check.status}`).join(", ")}`);
    escalation.push("one or more checks failed after the repair");
  }
  if (worker.launched && !worker.successful) {
    raise("high", `the Tirion worker did not complete successfully: ${workerFailureReasons.join("; ") || "no completion evidence"}`);
    escalation.push("Tirion did not complete successfully; a passing check cannot make this repair ready");
  }
  if (worker.launched && worker.evidenceProblems.length > 0) {
    raise("high", `the worker's run evidence is incomplete or inconsistent (${worker.evidenceProblems.length} problem(s))`);
    escalation.push("Tirion run evidence has problems; see the worker section");
  }
  if (validation !== null && validation.status !== "passed") {
    raise("high", "the worker's change violated the approved scope");
    escalation.push("scope violation");
  }
  if (!repoUnchanged && fingerprintBefore !== null) {
    raise("high", "the authoritative repository changed during the repair");
    escalation.push("authoritative repository changed");
  }
  const sonarInfo = sonarBlock(sonar, plan.sonarNotes);
  if (!sonarInfo.analysisOfFailingCommit) escalation.push("SonarQube has no analysis of the failing commit; the repair's quality gate is unverified");
  else escalation.push("SonarQube has not analysed the repaired code; the repair's quality gate is unverified");
  escalation.push("the process is not OS-confined beyond Tirion's own shell sandbox and the Redline guard hooks (no separate service account)");

  const allPassed = after.length > 0 && after.every((check) => check.status === "passed");
  // Every condition below must hold for a repair to be ready; passing checks never compensate for a worker that did not succeed.
  const workerCompletedSuccessfully =
    worker.launched && worker.successful && worker.exitCode === 0 && !worker.timedOut && worker.outcomeStatus === "completed" && worker.evidenceProblems.length === 0;
  const diffInScope = diffSha !== null && changedFiles.length > 0 && validation !== null && validation.status === "passed" && !validation.noChanges;
  const readiness: ProposalReadiness =
    status === "changes_captured" && workerCompletedSuccessfully && diffInScope && allPassed && repoUnchanged
      ? "ready_for_review"
      : status === "changes_captured" || status === "worker_unsuccessful" || status === "scope_violation"
        ? "needs_attention"
        : "no_repair";
  const headline =
    readiness === "ready_for_review"
      ? `Tirion changed ${changedFiles.map((file) => file.path).join(", ")}; the failure reproduced before and ${after.map((check) => check.name).join(", ")} pass after. Awaiting human approval.`
      : readiness === "needs_attention"
        ? `A change was captured but it needs attention before anyone approves it: ${reasons.concat(afterFailed.map((check) => `${check.name} ${check.status}`)).join("; ") || "see the report"}.`
        : `No repair proposal: ${status.replace(/_/g, " ")}${reasons.length > 0 ? ` (${reasons[0]})` : ""}.`;

  const proposal: RepairProposal = {
    format: PROPOSAL_FORMAT,
    version: 1,
    generatedAt: now().toISOString(),
    runId: options.runId,
    repairId,
    planDigest: handoff.planDigest,
    readiness,
    headline,
    ci: {
      repository: failure.repository, workflow: failure.workflow.name, runId: failure.workflow.runId, runUrl: failure.workflow.runUrl, attempt: failure.workflow.attempt,
      job: failure.failedJob.name, failedStep: failure.failedJob.failedStep, command: failure.failedJob.command, commit: failure.commit.sha, branch: failure.commit.branch,
      pullRequest: failure.pullRequest === null ? null : { number: failure.pullRequest.number, title: failure.pullRequest.title, url: failure.pullRequest.url }
    },
    failureSummary: `${failure.failedJob.name} / ${failure.failedJob.failedStep ?? "unknown step"} failed${failure.failedJob.command === null ? "" : ` (${failure.failedJob.command})`}. ${investigation.rootCause}`,
    diagnosis: {
      category: investigation.category, confidence: investigation.confidence, rootCause: investigation.rootCause, evidence: investigation.evidence,
      recommendedAction: `${investigation.recommendedAction.type}: ${investigation.recommendedAction.detail}`,
      investigator: { agent: investigation.provenance.agent, provider: investigation.provenance.provider, model: investigation.provenance.model, kind: investigation.provenance.providerKind }
    },
    implicated: {
      files: plan.expectedFiles,
      functions: functionsFromDiff(diff),
      functionsSource: diff === "" ? "no diff, so no function context" : "function context printed by git for each changed hunk",
      localization: describeLocalization(localization, plan.localizationNotes)
    },
    plan: { action: plan.action, risk: plan.risk, rule: plan.policyRule, summary: plan.summary, expectedFiles: plan.expectedFiles, requiredVerification: plan.requiredVerification, safetyRationale: plan.safetyRationale },
    repair: {
      status, reasons, steps,
      isolation: [
        "Tirion ran as the current Windows user in a disposable clone with its remote removed; the authoritative repository was never given to it.",
        `Tirion was launched with --shell-sandbox required, fail-on-ask permissions, ${WORKER_PROVIDER}/${WORKER_MODEL} pinned, no subagents or memory, and only an allowlisted environment (no GitHub, Sonar or model keys).`,
        "A Redline guard hook allowed only edits to the approved file(s) and a fixed set of npm/git commands; the diff was checked against the baseline afterwards.",
        "This is NOT the Stage 1 service-account isolation: other processes of the same user are outside the boundary."
      ],
      worker, changedFiles, diff, diffTruncated, diffSha256: diffSha, patchPath,
      validation: validation === null ? null : { status: validation.status, violations: validation.violations.map((v) => ({ kind: v.kind, path: v.path ?? null, detail: v.detail })), incomplete: validation.incomplete },
      authoritativeRepository: fingerprintBefore === null || fingerprintAfter === null ? null : { path: repoPath, unchanged: repoUnchanged, before: fingerprintBefore, after: fingerprintAfter },
      workspace: { attemptDir, worktree, baseCommit }
    },
    tests: { before, after, reproduced, summary: checksSummary(before, after) },
    sonar: sonarInfo,
    risk: { planned: plan.risk, classification, reasons: riskReasons, escalation },
    approval: { required: true, state: "pending", note: "Nothing has been applied, committed, pushed or merged. Approval only records a human decision; applying the patch is a separate human action." }
  };
  const proposalPath = join(attemptDir, "proposal.json");
  writeFileAtomic(proposalPath, JSON.stringify(proposal, null, 2));
  mkdirSync(dirname(latestAttemptPointer(options.runDir)), { recursive: true });
  writeFileAtomic(latestAttemptPointer(options.runDir), JSON.stringify({ attempt: attemptName, proposal: proposalPath }));
  return { proposal, proposalPath, attemptDir };
}
