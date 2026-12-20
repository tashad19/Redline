import { StageError, type StageErrorCode } from "./errors.ts";
import {
  ACTION_TYPES,
  CATEGORIES,
  RISK_LEVELS,
  type ChangedFilesSource,
  type Evidence,
  type FailedCiRun,
  type FailureInput,
  type FailureSource,
  type Investigation,
  type PlanAction,
  type PullRequestInfo,
  type RepairPlan,
  type VerificationResult
} from "./types.ts";

const ACTIONS: readonly PlanAction[] = ["attempt_fix", "report_only", "escalate"];
const CHANGED_FILES_SOURCES: readonly ChangedFilesSource[] = ["pull_request", "commit", "unavailable"];
/** owner/repository as GitHub allows it; also keeps a value from ever shaping a URL path. */
export const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

type Obj = Record<string, unknown>;

class Reader {
  readonly #stage: string;
  readonly #code: StageErrorCode;

  constructor(stage: string, code: StageErrorCode) {
    this.#stage = stage;
    this.#code = code;
  }

  bad(path: string, expected: string): never {
    throw new StageError(this.#stage, this.#code, `${path} must be ${expected}`);
  }

  obj(value: unknown, path: string): Obj {
    if (typeof value !== "object" || value === null || Array.isArray(value)) this.bad(path, "an object");
    return value as Obj;
  }

  arr(value: unknown, path: string): unknown[] {
    if (!Array.isArray(value)) this.bad(path, "an array");
    return value;
  }

  str(value: unknown, path: string): string {
    if (typeof value !== "string" || value.trim() === "") this.bad(path, "a non-empty string");
    return value;
  }

  num(value: unknown, path: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) this.bad(path, "a finite number");
    return value;
  }

  bool(value: unknown, path: string): boolean {
    if (typeof value !== "boolean") this.bad(path, "a boolean");
    return value;
  }

  oneOf<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
    if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
      this.bad(path, `one of ${allowed.join(", ")}`);
    }
    return value as T;
  }

  strings(value: unknown, path: string, allowEmpty = true): string[] {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) this.bad(path, "an array of strings");
    if (!allowEmpty && value.length === 0) this.bad(path, "a non-empty array");
    return value as string[];
  }

  nullableStr(value: unknown, path: string): string | null {
    return value === null ? null : this.str(value, path);
  }

  nullableNum(value: unknown, path: string): number | null {
    return value === null ? null : this.num(value, path);
  }

  count(value: unknown, path: string): number {
    const n = this.num(value, path);
    if (!Number.isInteger(n) || n < 0) this.bad(path, "a non-negative integer");
    return n;
  }

  evidence(value: unknown, path: string): Evidence[] {
    if (!Array.isArray(value)) this.bad(path, "an array of evidence entries");
    return value.map((entry, index) => {
      const item = this.obj(entry, `${path}[${index}]`);
      return { line: this.num(item.line, `${path}[${index}].line`), text: this.str(item.text, `${path}[${index}].text`) };
    });
  }
}

function readPullRequest(r: Reader, value: unknown, path: string): PullRequestInfo {
  const pr = r.obj(value, path);
  return {
    number: r.num(pr.number, `${path}.number`),
    title: r.str(pr.title, `${path}.title`),
    headSha: r.str(pr.headSha, `${path}.headSha`),
    author: r.str(pr.author, `${path}.author`),
    url: r.str(pr.url, `${path}.url`)
  };
}

function readSource(r: Reader, value: unknown): FailureSource {
  const source = r.obj(value, "failure.source");
  if (source.kind === "github-api") {
    return { kind: "github-api", apiUrl: r.str(source.apiUrl, "failure.source.apiUrl"), fetchedAt: r.str(source.fetchedAt, "failure.source.fetchedAt") };
  }
  if (source.kind === "fixture") return { kind: "fixture", description: r.str(source.description, "failure.source.description") };
  return r.bad("failure.source.kind", "fixture or github-api");
}

/**
 * Validates a failed-CI payload. `code` says whether it came from a fixture file or from an upstream stage.
 * Schema 1 (the original sample fixture, and checkpoints written before GitHub support) is upgraded to schema 2:
 * it always described a fixture, with a pull request and a known step and command.
 */
export function parseFailedCiRun(stage: string, value: unknown, code: StageErrorCode = "INVALID_STAGE_INPUT"): FailedCiRun {
  const r = new Reader(stage, code);
  const root = r.obj(value, "failure");
  const wf = r.obj(root.workflow, "failure.workflow");
  const job = r.obj(root.failedJob, "failure.failedJob");
  const workflow = {
    name: r.str(wf.name, "failure.workflow.name"),
    runId: r.num(wf.runId, "failure.workflow.runId"),
    runUrl: r.str(wf.runUrl, "failure.workflow.runUrl"),
    attempt: r.num(wf.attempt, "failure.workflow.attempt"),
    conclusion: r.str(wf.conclusion, "failure.workflow.conclusion")
  };

  if (root.schemaVersion === 1) {
    const pullRequest = readPullRequest(r, root.pullRequest, "failure.pullRequest");
    return {
      schemaVersion: 2,
      source: { kind: "fixture", description: r.str(root.source, "failure.source") },
      repository: r.str(root.repository, "failure.repository"),
      commit: { sha: pullRequest.headSha, branch: null },
      pullRequest,
      workflow: { ...workflow, event: null },
      failedJob: {
        id: null,
        name: r.str(job.name, "failure.failedJob.name"),
        failedStep: r.str(job.failedStep, "failure.failedJob.failedStep"),
        command: r.str(job.command, "failure.failedJob.command"),
        otherFailedJobs: [],
        logLinesNotRetained: 0,
        log: r.strings(job.log, "failure.failedJob.log", false)
      },
      changedFiles: r.strings(root.changedFiles, "failure.changedFiles"),
      changedFilesSource: "pull_request"
    };
  }
  if (root.schemaVersion !== 2) r.bad("failure.schemaVersion", "1 or 2");

  const commit = r.obj(root.commit, "failure.commit");
  return {
    schemaVersion: 2,
    source: readSource(r, root.source),
    repository: r.str(root.repository, "failure.repository"),
    commit: { sha: r.str(commit.sha, "failure.commit.sha"), branch: r.nullableStr(commit.branch, "failure.commit.branch") },
    pullRequest: root.pullRequest === null ? null : readPullRequest(r, root.pullRequest, "failure.pullRequest"),
    workflow: { ...workflow, event: r.nullableStr(wf.event, "failure.workflow.event") },
    failedJob: {
      id: r.nullableNum(job.id, "failure.failedJob.id"),
      name: r.str(job.name, "failure.failedJob.name"),
      failedStep: r.nullableStr(job.failedStep, "failure.failedJob.failedStep"),
      command: r.nullableStr(job.command, "failure.failedJob.command"),
      otherFailedJobs: r.strings(job.otherFailedJobs, "failure.failedJob.otherFailedJobs"),
      logLinesNotRetained: r.count(job.logLinesNotRetained, "failure.failedJob.logLinesNotRetained"),
      log: r.strings(job.log, "failure.failedJob.log", false)
    },
    changedFiles: r.strings(root.changedFiles, "failure.changedFiles"),
    changedFilesSource: r.oneOf(root.changedFilesSource, CHANGED_FILES_SOURCES, "failure.changedFilesSource")
  };
}

/** Validates what the `load_failure` stage was asked to load (workflow input, which is also stored in checkpoints). */
export function parseFailureInput(stage: string, value: unknown): FailureInput {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "source");
  if (root.kind === "fixture") return { kind: "fixture", fixturePath: r.str(root.fixturePath, "source.fixturePath") };
  if (root.kind !== "github") return r.bad("source.kind", "fixture or github");
  const repository = r.str(root.repository, "source.repository");
  if (!REPOSITORY_PATTERN.test(repository)) r.bad("source.repository", "an owner/repository name");
  const runId = r.num(root.runId, "source.runId");
  const attempt = r.num(root.attempt, "source.attempt");
  if (!Number.isSafeInteger(runId) || runId <= 0) r.bad("source.runId", "a positive integer");
  if (!Number.isSafeInteger(attempt) || attempt <= 0) r.bad("source.attempt", "a positive integer");
  return { kind: "github", repository, runId, attempt };
}

export function parseInvestigation(stage: string, value: unknown): Investigation {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "investigation");
  const action = r.obj(root.recommendedAction, "investigation.recommendedAction");
  const provenance = r.obj(root.provenance, "investigation.provenance");
  const confidence = r.num(root.confidence, "investigation.confidence");
  if (confidence < 0 || confidence > 1) r.bad("investigation.confidence", "between 0 and 1");
  const tokens = provenance.totalTokens;
  return {
    category: r.oneOf(root.category, CATEGORIES, "investigation.category"),
    confidence,
    rootCause: r.str(root.rootCause, "investigation.rootCause"),
    evidence: r.evidence(root.evidence, "investigation.evidence"),
    suspectedFiles: r.strings(root.suspectedFiles, "investigation.suspectedFiles"),
    recommendedAction: {
      type: r.oneOf(action.type, ACTION_TYPES, "investigation.recommendedAction.type"),
      detail: r.str(action.detail, "investigation.recommendedAction.detail")
    },
    repairRisk: r.oneOf(root.repairRisk, RISK_LEVELS, "investigation.repairRisk"),
    humanReviewRequired: r.bool(root.humanReviewRequired, "investigation.humanReviewRequired"),
    provenance: {
      agent: r.oneOf(provenance.agent, ["failure-investigator"] as const, "investigation.provenance.agent"),
      provider: r.str(provenance.provider, "investigation.provenance.provider"),
      providerKind: r.oneOf(provenance.providerKind, ["live", "scripted"] as const, "investigation.provenance.providerKind"),
      modelCalls: r.num(provenance.modelCalls, "investigation.provenance.modelCalls"),
      repairs: r.num(provenance.repairs, "investigation.provenance.repairs"),
      totalTokens: tokens === null ? null : r.num(tokens, "investigation.provenance.totalTokens"),
      durationMs: r.num(provenance.durationMs, "investigation.provenance.durationMs")
    }
  };
}

export function parseRepairPlan(stage: string, value: unknown): RepairPlan {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "plan");
  return {
    category: r.oneOf(root.category, CATEGORIES, "plan.category"),
    action: r.oneOf(root.action, ACTIONS, "plan.action"),
    risk: r.oneOf(root.risk, RISK_LEVELS, "plan.risk"),
    humanReviewRequired: r.bool(root.humanReviewRequired, "plan.humanReviewRequired"),
    policyRule: r.str(root.policyRule, "plan.policyRule"),
    summary: r.str(root.summary, "plan.summary"),
    suspectedRootCause: r.str(root.suspectedRootCause, "plan.suspectedRootCause"),
    expectedFiles: r.strings(root.expectedFiles, "plan.expectedFiles"),
    evidence: r.evidence(root.evidence, "plan.evidence"),
    safetyRationale: r.str(root.safetyRationale, "plan.safetyRationale"),
    requiredVerification: r.strings(root.requiredVerification, "plan.requiredVerification")
  };
}

export function parseVerification(stage: string, value: unknown): VerificationResult {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "verification");
  const checks = r.arr(root.checks, "verification.checks");
  if (root.codeModified !== false) r.bad("verification.codeModified", "false");
  return {
    status: r.oneOf(root.status, ["passed", "failed"] as const, "verification.status"),
    mode: "plan-dry-run",
    codeModified: false,
    note: r.str(root.note, "verification.note"),
    checks: checks.map((check, index) => {
      const item = r.obj(check, `verification.checks[${index}]`);
      return {
        name: r.str(item.name, `verification.checks[${index}].name`),
        passed: r.bool(item.passed, `verification.checks[${index}].passed`),
        detail: r.str(item.detail, `verification.checks[${index}].detail`)
      };
    })
  };
}
