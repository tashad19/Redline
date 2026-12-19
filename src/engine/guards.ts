import { StageError, type StageErrorCode } from "./errors.ts";
import {
  ACTION_TYPES,
  CATEGORIES,
  RISK_LEVELS,
  type Evidence,
  type FailedCiRun,
  type Investigation,
  type PlanAction,
  type RepairPlan,
  type VerificationResult
} from "./types.ts";

const ACTIONS: readonly PlanAction[] = ["attempt_fix", "report_only", "escalate"];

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
