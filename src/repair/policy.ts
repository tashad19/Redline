import { isProtectedPath } from "../engine/stages.ts";
import type { FailedCiRun, RepairPlan, VerificationResult } from "../engine/types.ts";
import { normalizeRepoPath, pathKey, PathPolicyError } from "./paths.ts";
import { canonicalJson, sha256Hex } from "./util.ts";

export type ScopeLimits = { maxChangedFiles: number; maxChangedLines: number };

/** The only files a worker may change. Everything else in the worktree must stay byte-for-byte what it was. */
export type ApprovedScope = { editable: string[]; limits: ScopeLimits };

export const DEFAULT_SCOPE_LIMITS: ScopeLimits = { maxChangedFiles: 1, maxChangedLines: 40 };

/**
 * Paths a worker may never be authorized to edit, on top of the planner's `isProtectedPath`: tests (a worker must fix the defect,
 * not the assertion), manifests and tool configuration, CI, ownership and ignore files, and anything that instructs or configures
 * an agent. A separate policy would have to authorize these; this phase has none.
 */
const WORKER_PROTECTED: readonly RegExp[] = [
  /(^|\/)(tests?|__tests__|spec|e2e|__snapshots__|fixtures?)(\/|$)/i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /\.snap$/i,
  /(^|\/)package\.json$/,
  /(^|\/)(tsconfig[^/]*|jsconfig[^/]*)\.json$/,
  /(^|\/)(vitest|jest|vite|webpack|rollup|babel|eslint|prettier|playwright|cypress)[^/]*\.(config\.)?[cm]?[jt]s(on)?$/i,
  /(^|\/)\.(eslintrc|prettierrc|babelrc|npmrc|nvmrc|editorconfig)[^/]*$/i,
  /(^|\/)eslint\.config\.[cm]?[jt]s$/i,
  /(^|\/)\.github\//,
  /(^|\/)CODEOWNERS$/,
  /(^|\/)\.git[^/]*$/,
  /(^|\/)(AGENTS|CLAUDE|GEMINI)\.md$/i,
  /(^|\/)\.(tirion|agents|claude|cursor|mcp)(\/|\.|$)/i,
  /(^|\/)tirion-settings\.toml$/i,
  /(^|\/)(Dockerfile|docker-compose[^/]*|Makefile)$/i,
  /(^|\/)\.env/i,
  /\.(pem|key|p12|pfx)$/i,
  /(^|\/)(sonar-project\.properties|renovate\.json|dependabot\.ya?ml)$/i
];

export function isWorkerProtectedPath(path: string): boolean {
  return isProtectedPath(path) || WORKER_PROTECTED.some((pattern) => pattern.test(path));
}

export class ScopeError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`scope cannot be authorized: ${problems.join("; ")}`);
    this.name = "ScopeError";
    this.problems = problems;
  }
}

/** Normalizes and validates the plan's expected files into an authorizable scope. Every problem is reported, none is repaired. */
export function authorizeScope(editable: readonly string[], limits: Partial<ScopeLimits> = {}): ApprovedScope {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  for (const raw of editable) {
    let path: string;
    try {
      path = normalizeRepoPath(raw);
    } catch (error) {
      problems.push(error instanceof PathPolicyError ? error.message : String(error));
      continue;
    }
    if (isWorkerProtectedPath(path)) problems.push(`${path} is a protected path and cannot be authorized for a worker`);
    const key = pathKey(path);
    if (seen.has(key) && seen.get(key) !== path) problems.push(`${path} and ${seen.get(key)} differ only by case`);
    seen.set(key, path);
  }
  if (seen.size === 0 && problems.length === 0) problems.push("no files are in scope");
  const merged: ScopeLimits = { ...DEFAULT_SCOPE_LIMITS, ...limits };
  if (!Number.isSafeInteger(merged.maxChangedFiles) || merged.maxChangedFiles < 1) problems.push("maxChangedFiles must be a positive integer");
  if (!Number.isSafeInteger(merged.maxChangedLines) || merged.maxChangedLines < 1) problems.push("maxChangedLines must be a positive integer");
  if (problems.length > 0) throw new ScopeError(problems);
  return { editable: [...seen.values()].sort(), limits: { ...merged, maxChangedFiles: Math.min(merged.maxChangedFiles, seen.size) } };
}

/** Why a verified plan may still not be handed to a worker. Empty means eligible. */
export function repairEligibilityProblems(plan: RepairPlan, verification: VerificationResult): string[] {
  const problems: string[] = [];
  if (plan.action !== "attempt_fix") problems.push(`plan action is ${plan.action}, not attempt_fix`);
  if (verification.status !== "passed") problems.push("plan verification did not pass");
  if (plan.risk === "high" || plan.risk === "unknown") problems.push(`plan risk is ${plan.risk}`);
  if (plan.humanReviewRequired) problems.push("the plan requires human review");
  if (plan.category !== "test" && plan.category !== "lint" && plan.category !== "type_check") problems.push(`category ${plan.category} is not repairable by a worker`);
  try {
    authorizeScope(plan.expectedFiles);
  } catch (error) {
    problems.push(error instanceof ScopeError ? error.message : String(error));
  }
  return problems;
}

/**
 * A stable fingerprint of exactly what a human is authorizing: which failure, at which commit, and which files may change.
 * Evidence and root cause are included so that a re-planned run with different reasoning is a different authorization.
 */
export function computePlanDigest(input: { failure: Pick<FailedCiRun, "repository" | "commit" | "pullRequest" | "workflow">; plan: RepairPlan }): string {
  const { failure, plan } = input;
  return sha256Hex(
    canonicalJson({
      v: 1,
      repository: failure.repository.toLowerCase(),
      commitSha: failure.commit.sha,
      pullRequest: failure.pullRequest?.number ?? null,
      workflowRunId: failure.workflow.runId,
      workflowAttempt: failure.workflow.attempt,
      action: plan.action,
      category: plan.category,
      risk: plan.risk,
      policyRule: plan.policyRule,
      expectedFiles: [...plan.expectedFiles].sort(),
      rootCause: plan.suspectedRootCause,
      evidence: plan.evidence
    })
  );
}

export type RepairAuthorization = {
  planDigest: string;
  suppliedDigest: string;
  authorizedAt: string;
  via: "--authorize-repair";
};

export class AuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthorizationError";
  }
}

const DIGEST = /^[0-9a-f]{64}$/;

/** Authorization is only the exact full digest of the plan; a missing, abbreviated or different value never authorizes. */
export function authorizeRepair(computedDigest: string, supplied: string | undefined, now: Date = new Date()): RepairAuthorization {
  if (!DIGEST.test(computedDigest)) throw new AuthorizationError("the computed plan digest is not a sha256");
  if (supplied === undefined || supplied.trim() === "") throw new AuthorizationError(`repair is not authorized: pass --authorize-repair ${computedDigest}`);
  if (!DIGEST.test(supplied)) throw new AuthorizationError("--authorize-repair needs the full 64-character plan digest");
  if (supplied !== computedDigest) throw new AuthorizationError("--authorize-repair does not match this plan's digest; the plan may have changed");
  return { planDigest: computedDigest, suppliedDigest: supplied, authorizedAt: now.toISOString(), via: "--authorize-repair" };
}
