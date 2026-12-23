import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "../engine/fs-util.ts";
import { parseFailedCiRun, parseInvestigation, parseLocalization, parseRepairPlan, parseSonarIntelligence, parseVerification, REPOSITORY_PATTERN } from "../engine/guards.ts";
import { loadCheckpoint } from "../engine/checkpoint-store.ts";
import { pathWithin } from "../engine/safe-path.ts";
import { verifyPlan } from "../engine/stages.ts";
import type { FailedCiRun, Investigation, RepairPlan, VerificationResult } from "../engine/types.ts";
import { acquireLock } from "../github/lock.ts";
import { repairLedgerPath } from "./ledger.ts";
import { authorizeRepair, computePlanDigest, repairEligibilityProblems, AuthorizationError, type PlanDigestContext, type RepairAuthorization } from "./policy.ts";
import type { Localization } from "../localize/types.ts";
import type { SonarIntelligence } from "../sonar/types.ts";
import { pathKey } from "./paths.ts";
import { canonicalJson, compareCodeUnits, isRecord, sha256Hex } from "./util.ts";

const HANDOFF_FORMAT = "redline-verified-repair-handoff";
const AUTHORIZATION_FORMAT = "redline-repair-authorization";
const DIGEST = /^[0-9a-f]{64}$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PLAN_DIGEST_VERSION = 2;

export type VerifiedRepairHandoffBody = {
  format: typeof HANDOFF_FORMAT;
  version: 1;
  planDigestVersion: typeof PLAN_DIGEST_VERSION;
  runId: string;
  createdAt: string;
  failure: PlanDigestContext;
  plan: RepairPlan;
  verification: VerificationResult;
  verificationContextDigest: string;
  planDigest: string;
  eligibilityProblems: string[];
};

export type VerifiedRepairHandoff = VerifiedRepairHandoffBody & { contentDigest: string };

export type RepairAuthorizationRecordBody = {
  format: typeof AUTHORIZATION_FORMAT;
  version: 1;
  runId: string;
  repairId: string;
  planDigest: string;
  handoffDigest: string;
  authorization: RepairAuthorization;
  createdAt: string;
};

export type RepairAuthorizationRecord = RepairAuthorizationRecordBody & { contentDigest: string };

export class RepairHandoffError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepairHandoffError";
  }
}

export function repairHandoffPath(runDir: string): string {
  return pathWithin(runDir, join(runDir, "repair", "handoff.json"));
}

export function repairAuthorizationPath(handoffPath: string): string {
  return pathWithin(dirname(handoffPath), join(dirname(handoffPath), "authorization.json"));
}

function contentDigest<T extends object>(body: T): string {
  return sha256Hex(canonicalJson(body));
}

function failureIdentity(failure: FailedCiRun): PlanDigestContext {
  return {
    repository: failure.repository,
    commit: { sha: failure.commit.sha },
    pullRequest: failure.pullRequest === null ? null : { number: failure.pullRequest.number },
    workflow: { runId: failure.workflow.runId, attempt: failure.workflow.attempt }
  };
}

export function createVerifiedRepairHandoff(input: {
  runId: string;
  failure: FailedCiRun;
  investigation: Investigation;
  sonar?: SonarIntelligence;
  localization?: Localization;
  plan: RepairPlan;
  verification: VerificationResult;
  now?: Date;
}): VerifiedRepairHandoff | null {
  const failure = parseFailedCiRun("repair-handoff", input.failure);
  if (failure.source.kind !== "github-api") return null;
  if (!RUN_ID.test(input.runId) || input.runId.includes("..")) throw new RepairHandoffError("invalid run id");
  const investigation = parseInvestigation("repair-handoff", input.investigation);
  const sonar = input.sonar === undefined ? undefined : parseSonarIntelligence("repair-handoff", input.sonar);
  const localization = input.localization === undefined ? undefined : parseLocalization("repair-handoff", input.localization);
  const plan = parseRepairPlan("repair-handoff", input.plan);
  const verification = parseVerification("repair-handoff", input.verification);
  const recomputed = verifyPlan(failure, investigation, plan, sonar, localization);
  if (canonicalJson(recomputed) !== canonicalJson(verification)) {
    throw new RepairHandoffError("stored plan verification does not match an independent verification of its inputs");
  }
  const identity = failureIdentity(failure);
  const body: VerifiedRepairHandoffBody = {
    format: HANDOFF_FORMAT,
    version: 1,
    planDigestVersion: PLAN_DIGEST_VERSION,
    runId: input.runId,
    createdAt: (input.now ?? new Date()).toISOString(),
    failure: identity,
    plan,
    verification,
    verificationContextDigest: contentDigest({
      failure,
      investigation,
      sonar: sonar ?? null,
      localization: localization ?? null
    }),
    planDigest: computePlanDigest({ failure: identity, plan }),
    eligibilityProblems: repairEligibilityProblems(plan, verification)
  };
  return { ...body, contentDigest: contentDigest(body) };
}

function parseFailureIdentity(value: unknown): PlanDigestContext {
  if (!isRecord(value) || !REPOSITORY_PATTERN.test(String(value.repository))) throw new RepairHandoffError("handoff failure identity is invalid");
  const commit = value.commit;
  const pullRequest = value.pullRequest;
  const workflow = value.workflow;
  if (!isRecord(commit) || typeof commit.sha !== "string" || commit.sha.length === 0) throw new RepairHandoffError("handoff commit is invalid");
  if (pullRequest !== null && (!isRecord(pullRequest) || !Number.isSafeInteger(pullRequest.number) || Number(pullRequest.number) < 1)) {
    throw new RepairHandoffError("handoff pull request identity is invalid");
  }
  if (!isRecord(workflow) || !Number.isSafeInteger(workflow.runId) || Number(workflow.runId) < 1 || !Number.isSafeInteger(workflow.attempt) || Number(workflow.attempt) < 1) {
    throw new RepairHandoffError("handoff workflow identity is invalid");
  }
  const identity: PlanDigestContext = {
    repository: value.repository as string,
    commit: { sha: commit.sha },
    pullRequest: pullRequest === null ? null : { number: Number((pullRequest as Record<string, unknown>).number) },
    workflow: { runId: Number(workflow.runId), attempt: Number(workflow.attempt) }
  };
  if (canonicalJson(value) !== canonicalJson(identity)) throw new RepairHandoffError("handoff failure identity contains unexpected fields");
  return identity;
}

export function readVerifiedRepairHandoff(path: string): VerifiedRepairHandoff {
  if (existsSync(`${path}.tmp`)) throw new RepairHandoffError(`handoff ${path} has an incomplete temporary write`);
  if (!existsSync(path)) throw new RepairHandoffError(`no verified repair handoff at ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new RepairHandoffError(`handoff ${path} is not valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(parsed) || parsed.format !== HANDOFF_FORMAT || parsed.version !== 1 || parsed.planDigestVersion !== PLAN_DIGEST_VERSION) {
    throw new RepairHandoffError(`handoff ${path} has an unsupported format`);
  }
  const handoffKeys = ["contentDigest", "createdAt", "eligibilityProblems", "failure", "format", "plan", "planDigest", "planDigestVersion", "runId", "verification", "verificationContextDigest", "version"];
  if (canonicalJson(Object.keys(parsed).sort(compareCodeUnits)) !== canonicalJson(handoffKeys)) throw new RepairHandoffError("handoff contains unexpected fields");
  if (typeof parsed.contentDigest !== "string" || !DIGEST.test(parsed.contentDigest)) throw new RepairHandoffError(`handoff ${path} has no valid content digest`);
  const { contentDigest: storedDigest, ...storedBody } = parsed;
  if (contentDigest(storedBody) !== storedDigest) throw new RepairHandoffError(`handoff ${path} content digest does not match`);
  if (typeof parsed.runId !== "string" || !RUN_ID.test(parsed.runId) || parsed.runId.includes("..")) throw new RepairHandoffError("handoff run id is invalid");
  if (typeof parsed.createdAt !== "string" || Number.isNaN(Date.parse(parsed.createdAt))) throw new RepairHandoffError("handoff timestamp is invalid");
  if (typeof parsed.planDigest !== "string" || !DIGEST.test(parsed.planDigest)) throw new RepairHandoffError("handoff plan digest is invalid");
  if (typeof parsed.verificationContextDigest !== "string" || !DIGEST.test(parsed.verificationContextDigest)) {
    throw new RepairHandoffError("handoff verification context digest is invalid");
  }

  const failure = parseFailureIdentity(parsed.failure);
  const plan = parseRepairPlan("repair-handoff", parsed.plan);
  const verification = parseVerification("repair-handoff", parsed.verification);
  if (canonicalJson(parsed.plan) !== canonicalJson(plan)) throw new RepairHandoffError("handoff plan contains unsupported or non-canonical fields");
  if (canonicalJson(parsed.verification) !== canonicalJson(verification)) throw new RepairHandoffError("handoff verification contains unsupported or non-canonical fields");
  if (computePlanDigest({ failure, plan }) !== parsed.planDigest) throw new RepairHandoffError("handoff plan digest does not match its failure and plan");

  const problems = repairEligibilityProblems(plan, verification);
  if (!Array.isArray(parsed.eligibilityProblems) || parsed.eligibilityProblems.some((item) => typeof item !== "string") || canonicalJson(parsed.eligibilityProblems) !== canonicalJson(problems)) {
    throw new RepairHandoffError("handoff eligibility does not match the verified plan");
  }
  return {
    format: HANDOFF_FORMAT,
    version: 1,
    planDigestVersion: PLAN_DIGEST_VERSION,
    runId: parsed.runId,
    createdAt: parsed.createdAt,
    failure,
    plan,
    verification,
    verificationContextDigest: parsed.verificationContextDigest,
    planDigest: parsed.planDigest,
    eligibilityProblems: problems,
    contentDigest: storedDigest
  };
}

export function persistVerifiedRepairHandoff(path: string, handoff: VerifiedRepairHandoff): VerifiedRepairHandoff {
  mkdirSync(dirname(path), { recursive: true });
  pathWithin(dirname(path), `${path}.lock`);
  const release = acquireLock(`${path}.lock`);
  try {
    if (existsSync(`${path}.tmp`)) throw new RepairHandoffError(`handoff ${path} has an incomplete temporary write`);
    if (existsSync(path)) {
      const current = readVerifiedRepairHandoff(path);
      if (
        current.planDigest === handoff.planDigest &&
        current.verificationContextDigest === handoff.verificationContextDigest &&
        canonicalJson(current.failure) === canonicalJson(handoff.failure) &&
        canonicalJson(current.verification) === canonicalJson(handoff.verification) &&
        canonicalJson(current.eligibilityProblems) === canonicalJson(handoff.eligibilityProblems)
      ) {
        return current;
      }
      if (existsSync(repairAuthorizationPath(path))) throw new RepairHandoffError("cannot replace a handoff after its authorization was recorded; create a new repair run");
    } else if (existsSync(repairAuthorizationPath(path))) {
      throw new RepairHandoffError("an authorization record exists without its handoff; refusing to replace either");
    }
    writeFileAtomic(path, JSON.stringify(handoff));
    return handoff;
  } finally {
    release();
  }
}

function parseAuthorizationRecord(path: string): RepairAuthorizationRecord {
  if (existsSync(`${path}.tmp`)) throw new RepairHandoffError(`authorization ${path} has an incomplete temporary write`);
  if (!existsSync(path)) throw new RepairHandoffError(`no repair authorization at ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new RepairHandoffError(`authorization ${path} is not valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(parsed) || parsed.format !== AUTHORIZATION_FORMAT || parsed.version !== 1) throw new RepairHandoffError(`authorization ${path} has an unsupported format`);
  const authorizationKeys = ["authorization", "contentDigest", "createdAt", "format", "handoffDigest", "planDigest", "repairId", "runId", "version"];
  if (canonicalJson(Object.keys(parsed).sort(compareCodeUnits)) !== canonicalJson(authorizationKeys)) throw new RepairHandoffError("authorization contains unexpected fields");
  if (typeof parsed.contentDigest !== "string" || !DIGEST.test(parsed.contentDigest)) throw new RepairHandoffError(`authorization ${path} has no valid content digest`);
  const { contentDigest: storedDigest, ...body } = parsed;
  if (contentDigest(body) !== storedDigest) throw new RepairHandoffError(`authorization ${path} content digest does not match`);
  if (typeof parsed.runId !== "string" || !RUN_ID.test(parsed.runId) || typeof parsed.repairId !== "string" || !/^rr-[0-9a-f]{32}$/.test(parsed.repairId)) {
    throw new RepairHandoffError("authorization identity is invalid");
  }
  if (typeof parsed.planDigest !== "string" || !DIGEST.test(parsed.planDigest) || typeof parsed.handoffDigest !== "string" || !DIGEST.test(parsed.handoffDigest)) {
    throw new RepairHandoffError("authorization digest fields are invalid");
  }
  if (typeof parsed.createdAt !== "string" || Number.isNaN(Date.parse(parsed.createdAt)) || !isRecord(parsed.authorization)) throw new RepairHandoffError("authorization metadata is invalid");
  const authorization = parsed.authorization as unknown as RepairAuthorization;
  const authorizationFields = Object.keys(authorization).sort(compareCodeUnits);
  if (
    canonicalJson(authorizationFields) !== canonicalJson(["authorizedAt", "planDigest", "suppliedDigest", "via"]) ||
    authorization.planDigest !== parsed.planDigest ||
    authorization.suppliedDigest !== parsed.planDigest ||
    authorization.via !== "--authorize-repair" ||
    typeof authorization.authorizedAt !== "string" ||
    Number.isNaN(Date.parse(authorization.authorizedAt)) ||
    parsed.repairId !== `rr-${parsed.planDigest.slice(0, 32)}`
  ) {
    throw new RepairHandoffError("authorization does not match its plan digest");
  }
  return { ...(body as RepairAuthorizationRecordBody), contentDigest: storedDigest };
}

/** Reads and verifies a recorded human authorization (digest, format, identity). It does not compare it with a handoff. */
export function readRepairAuthorization(path: string): RepairAuthorizationRecord {
  return parseAuthorizationRecord(path);
}

export function authorizeVerifiedRepairHandoff(
  handoffPath: string,
  suppliedDigest: string | undefined,
  now: Date = new Date()
): { path: string; record: RepairAuthorizationRecord; alreadyAuthorized: boolean } {
  pathWithin(dirname(handoffPath), `${handoffPath}.lock`);
  const releaseHandoff = acquireLock(`${handoffPath}.lock`);
  try {
    const handoff = readVerifiedRepairHandoff(handoffPath);
    const runDir = dirname(dirname(resolve(handoffPath)));
    if (pathKey(repairHandoffPath(runDir)) !== pathKey(resolve(handoffPath))) throw new RepairHandoffError("handoff is not at the expected run artifact path");
    const saved = loadCheckpoint(runDir, handoff.runId);
    if (saved === undefined) throw new RepairHandoffError("the verified-plan checkpoint is missing");
    const checkpointHandoff = createRepairHandoffFromCheckpoint(handoff.runId, saved.checkpoint);
    if (
      checkpointHandoff === null ||
      checkpointHandoff.planDigest !== handoff.planDigest ||
      checkpointHandoff.verificationContextDigest !== handoff.verificationContextDigest ||
      canonicalJson(checkpointHandoff.verification) !== canonicalJson(handoff.verification)
    ) {
      throw new RepairHandoffError("handoff no longer matches an independently verified finished checkpoint");
    }
    if (handoff.eligibilityProblems.length > 0) throw new AuthorizationError(`repair handoff is not eligible: ${handoff.eligibilityProblems.join("; ")}`);
    const authorization = authorizeRepair(handoff.planDigest, suppliedDigest, now);
    const path = repairAuthorizationPath(handoffPath);
    pathWithin(dirname(path), `${path}.lock`);
    const releaseAuthorization = acquireLock(`${path}.lock`);
    try {
      if (existsSync(path)) {
        const existing = parseAuthorizationRecord(path);
        if (existing.runId !== handoff.runId || existing.planDigest !== handoff.planDigest || existing.handoffDigest !== handoff.contentDigest) {
          throw new RepairHandoffError("a different handoff is already authorized for this run");
        }
        return { path, record: existing, alreadyAuthorized: true };
      }
      if (existsSync(`${path}.tmp`)) throw new RepairHandoffError(`authorization ${path} has an incomplete temporary write`);
      const ledgerPath = repairLedgerPath(runDir, `rr-${handoff.planDigest.slice(0, 32)}`);
      if (existsSync(ledgerPath)) throw new RepairHandoffError("a repair ledger already exists for this plan; refusing a second authorization");
      const body: RepairAuthorizationRecordBody = {
        format: AUTHORIZATION_FORMAT,
        version: 1,
        runId: handoff.runId,
        repairId: `rr-${handoff.planDigest.slice(0, 32)}`,
        planDigest: handoff.planDigest,
        handoffDigest: handoff.contentDigest,
        authorization,
        createdAt: now.toISOString()
      };
      const record = { ...body, contentDigest: contentDigest(body) };
      writeFileAtomic(path, JSON.stringify(record));
      return { path, record, alreadyAuthorized: false };
    } finally {
      releaseAuthorization();
    }
  } finally {
    releaseHandoff();
  }
}

export type CheckpointContext = {
  failure: FailedCiRun;
  investigation: Investigation;
  sonar: SonarIntelligence;
  localization: Localization | undefined;
  plan: RepairPlan;
  verification: VerificationResult;
};

/** The validated stage outputs of a finished checkpoint. Every stage output is parsed again, never trusted as stored. */
export function readCheckpointContext(checkpoint: unknown): CheckpointContext {
  if (!isRecord(checkpoint) || !isRecord(checkpoint.state) || !isRecord(checkpoint.state.nodes)) throw new RepairHandoffError("checkpoint has no workflow node state");
  const nodes = checkpoint.state.nodes;
  const content = (name: string): unknown => {
    const node = nodes[name];
    if (!isRecord(node) || !("content" in node)) throw new RepairHandoffError(`checkpoint is missing the ${name} stage output`);
    return node.content;
  };
  const localizationValue = content("localize_failure");
  return {
    failure: parseFailedCiRun("repair-handoff", content("load_failure")),
    investigation: parseInvestigation("repair-handoff", content("investigate_failure")),
    sonar: parseSonarIntelligence("repair-handoff", content("gather_sonar_intelligence")),
    localization: localizationValue === null ? undefined : parseLocalization("repair-handoff", localizationValue),
    plan: parseRepairPlan("repair-handoff", content("plan_repair")),
    verification: parseVerification("repair-handoff", content("verify_plan"))
  };
}

export function createRepairHandoffFromCheckpoint(runId: string, checkpoint: unknown, now: Date = new Date()): VerifiedRepairHandoff | null {
  const requiredStages = ["load_failure", "investigate_failure", "localize_failure", "gather_sonar_intelligence", "plan_repair", "verify_plan", "write_morning_report"];
  const completedNodeIds = isRecord(checkpoint) ? checkpoint.completedNodeIds : undefined;
  if (
    !isRecord(checkpoint) ||
    checkpoint.phase !== "finished" ||
    !Array.isArray(completedNodeIds) ||
    !requiredStages.every((stage) => completedNodeIds.includes(stage))
  ) {
    throw new RepairHandoffError("repair handoff export requires a finished checkpoint with a completed verify_plan stage");
  }
  if (!isRecord(checkpoint.state) || !isRecord(checkpoint.state.nodes)) throw new RepairHandoffError("checkpoint has no workflow node state");
  const nodes = checkpoint.state.nodes;
  const content = (name: string): unknown => {
    const node = nodes[name];
    if (!isRecord(node) || !("content" in node)) throw new RepairHandoffError(`checkpoint is missing the ${name} stage output`);
    return node.content;
  };
  const failure = parseFailedCiRun("repair-handoff", content("load_failure"));
  const investigation = parseInvestigation("repair-handoff", content("investigate_failure"));
  const sonar = parseSonarIntelligence("repair-handoff", content("gather_sonar_intelligence"));
  const localizationValue = content("localize_failure");
  const localization = localizationValue === null ? undefined : parseLocalization("repair-handoff", localizationValue);
  const plan = parseRepairPlan("repair-handoff", content("plan_repair"));
  const verification = parseVerification("repair-handoff", content("verify_plan"));
  return createVerifiedRepairHandoff({ runId, failure, investigation, sonar, localization, plan, verification, now });
}
