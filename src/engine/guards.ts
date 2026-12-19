import { StageError, type StageErrorCode } from "./errors.ts";
import type {
  Classification,
  Evidence,
  FailedCiRun,
  FailureCategory,
  PlanAction,
  RepairPlan,
  RiskLevel,
  VerificationResult
} from "./types.ts";

const CATEGORIES: readonly FailureCategory[] = ["test", "lint", "type-check", "dependency", "infrastructure", "unknown"];
const ACTIONS: readonly PlanAction[] = ["attempt_fix", "report_only", "escalate"];
const RISKS: readonly RiskLevel[] = ["low", "medium", "high", "unknown"];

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

  evidence(value: unknown, path: string): Evidence[] {
    if (!Array.isArray(value)) this.bad(path, "an array of evidence entries");
    return value.map((entry, index) => {
      const item = this.obj(entry, `${path}[${index}]`);
      return { line: this.num(item.line, `${path}[${index}].line`), text: this.str(item.text, `${path}[${index}].text`) };
    });
  }
}

/** Validates a failed-CI payload. `code` says whether it came from a fixture file or from an upstream stage. */
export function parseFailedCiRun(stage: string, value: unknown, code: StageErrorCode = "INVALID_STAGE_INPUT"): FailedCiRun {
  const r = new Reader(stage, code);
  const root = r.obj(value, "failure");
  if (root.schemaVersion !== 1) r.bad("failure.schemaVersion", "1");
  const pr = r.obj(root.pullRequest, "failure.pullRequest");
  const wf = r.obj(root.workflow, "failure.workflow");
  const job = r.obj(root.failedJob, "failure.failedJob");
  return {
    schemaVersion: 1,
    source: r.str(root.source, "failure.source"),
    repository: r.str(root.repository, "failure.repository"),
    pullRequest: {
      number: r.num(pr.number, "failure.pullRequest.number"),
      title: r.str(pr.title, "failure.pullRequest.title"),
      headSha: r.str(pr.headSha, "failure.pullRequest.headSha"),
      author: r.str(pr.author, "failure.pullRequest.author"),
      url: r.str(pr.url, "failure.pullRequest.url")
    },
    workflow: {
      name: r.str(wf.name, "failure.workflow.name"),
      runId: r.num(wf.runId, "failure.workflow.runId"),
      runUrl: r.str(wf.runUrl, "failure.workflow.runUrl"),
      attempt: r.num(wf.attempt, "failure.workflow.attempt"),
      conclusion: r.str(wf.conclusion, "failure.workflow.conclusion")
    },
    failedJob: {
      name: r.str(job.name, "failure.failedJob.name"),
      failedStep: r.str(job.failedStep, "failure.failedJob.failedStep"),
      command: r.str(job.command, "failure.failedJob.command"),
      log: r.strings(job.log, "failure.failedJob.log", false)
    },
    changedFiles: r.strings(root.changedFiles, "failure.changedFiles")
  };
}

export function parseClassification(stage: string, value: unknown): Classification {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "classification");
  const candidates = r.arr(root.candidates, "classification.candidates");
  return {
    category: r.oneOf(root.category, CATEGORIES, "classification.category"),
    confidence: r.oneOf(root.confidence, ["high", "low"] as const, "classification.confidence"),
    rationale: r.str(root.rationale, "classification.rationale"),
    evidence: r.evidence(root.evidence, "classification.evidence"),
    errorCodes: r.strings(root.errorCodes, "classification.errorCodes"),
    referencedFiles: r.strings(root.referencedFiles, "classification.referencedFiles"),
    candidates: candidates.map((candidate, index) => {
      const item = r.obj(candidate, `classification.candidates[${index}]`);
      return {
        category: r.oneOf(item.category, CATEGORIES, `classification.candidates[${index}].category`),
        matches: r.num(item.matches, `classification.candidates[${index}].matches`)
      };
    })
  };
}

export function parseRepairPlan(stage: string, value: unknown): RepairPlan {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "plan");
  return {
    category: r.oneOf(root.category, CATEGORIES, "plan.category"),
    action: r.oneOf(root.action, ACTIONS, "plan.action"),
    risk: r.oneOf(root.risk, RISKS, "plan.risk"),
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
