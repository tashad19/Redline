import { inspectGatewayJournal, type GatewayRecord } from "./journal.ts";
import { PINNED_MODEL, PINNED_PROVIDER } from "./policy.ts";

/**
 * Turns a gateway journal into evidence about provider requests. The journal is written by the supervisor from what crossed the
 * worker's only network path, so it does not depend on anything the worker (Tirion) reports. The worker's own request count is
 * used only to CROSS-CHECK the journal: a disagreement means a contradiction, never a correction.
 *
 * "Corroborated" means the journal is internally complete and consistent with the pinned provider and model. It is not an
 * acceptance, and the limitations below always apply.
 */
export const GATEWAY_LIMITATIONS: readonly string[] = [
  "the journal is an unkeyed hash chain: another process of the same Windows user can rewrite and re-chain it",
  "completeness holds only while the worker's sole egress is the gateway; it relies on the container having no network capability, which the sandbox tests demonstrate for this host",
  "the served model is what the provider's response says; the real provider's naming (exact id versus a dated alias) has not been observed in a live run"
];

export type GatewayEvidence =
  | { state: "absent" }
  | { state: "corrupt"; reason: string }
  | {
      state: "ok";
      strayTemp: boolean;
      closed: boolean;
      header: Record<string, unknown>;
      inference: {
        started: number;
        completedOk: number;
        otherOutcomes: Record<string, number>;
        unmatchedStarts: number[];
        servedModels: string[];
        wrongServedModel: boolean;
        missingServedModel: boolean;
        deniedInference: number;
      };
      modelsExchanges: number;
      violations: number;
      deniedCount: number;
      deniedTargets: string[];
      /** Denied records were capped, so the count of denied inference attempts may be understated. */
      deniedTruncated: boolean;
    };

export function assessGatewayJournal(path: string | null | undefined, options: { pinnedModel?: string } = {}): GatewayEvidence {
  if (path === null || path === undefined) return { state: "absent" };
  const inspection = inspectGatewayJournal(path);
  if (inspection.status === "missing") return { state: "absent" };
  if (inspection.status === "corrupt") return { state: "corrupt", reason: inspection.reason };
  const pinnedModel = options.pinnedModel ?? PINNED_MODEL;
  const records = inspection.records;
  const starts = new Map<number, GatewayRecord>();
  const completions = new Map<number, GatewayRecord>();
  let modelsExchanges = 0;
  let violations = 0;
  let deniedCount = 0;
  let deniedInference = 0;
  const deniedTargets = new Set<string>();
  let closed = false;
  let deniedTruncated = false;
  for (const record of records) {
    const data = record.data;
    if (record.kind === "exchange_started" && data.route !== "models") starts.set(Number(data.seq), record);
    else if (record.kind === "exchange_started") modelsExchanges += 1;
    else if (record.kind === "exchange_completed" && data.route !== "models") completions.set(Number(data.seq), record);
    else if (record.kind === "violation") violations += 1;
    else if (record.kind === "connect_denied" || record.kind === "route_denied") {
      deniedCount += 1;
      if (data.route === "chat_completions" || data.route === "responses") deniedInference += 1;
      if (typeof data.target === "string") deniedTargets.add(data.target);
      if (typeof data.host === "string" && typeof data.path === "string") deniedTargets.add(`${data.host}${data.path}`);
    } else if (record.kind === "closed") {
      closed = true;
      if (Number(data.denied ?? 0) > Number(data.deniedRecorded ?? 0)) deniedTruncated = true;
    }
  }
  const otherOutcomes: Record<string, number> = {};
  const servedModels = new Set<string>();
  let completedOk = 0;
  let wrongServedModel = false;
  let missingServedModel = false;
  const unmatchedStarts: number[] = [];
  for (const [seq] of starts) {
    const completion = completions.get(seq);
    if (completion === undefined) {
      unmatchedStarts.push(seq);
      continue;
    }
    const outcome = String(completion.data.outcome);
    if (outcome === "complete") completedOk += 1;
    else otherOutcomes[outcome] = (otherOutcomes[outcome] ?? 0) + 1;
    const served = Array.isArray(completion.data.servedModels) ? (completion.data.servedModels as unknown[]).map(String) : [];
    for (const model of served) servedModels.add(model);
    if (outcome === "complete" || outcome === "truncated") {
      if (served.length === 0) missingServedModel = true;
      if (served.some((model) => model !== pinnedModel)) wrongServedModel = true;
    }
  }
  return {
    state: "ok",
    strayTemp: inspection.strayTemp,
    closed,
    header: inspection.header,
    inference: { started: starts.size, completedOk, otherOutcomes, unmatchedStarts, servedModels: [...servedModels].sort((a, b) => a.localeCompare(b)), wrongServedModel, missingServedModel, deniedInference },
    modelsExchanges,
    violations,
    deniedCount,
    deniedTargets: [...deniedTargets].sort((a, b) => a.localeCompare(b)).slice(0, 20),
    deniedTruncated
  };
}

export type GatewayFindings = {
  /** True only if the journal alone shows a complete, consistent, correctly pinned set of provider exchanges. */
  corroborated: boolean;
  problems: string[];
  notes: string[];
  limitations: readonly string[];
};

/**
 * `worker` carries what Tirion's own result claims. Provider requests it says it made must equal what the gateway accounted for
 * (exchanges started plus inference attempts the gateway refused); anything else is a contradiction.
 */
export function gatewayFindings(evidence: GatewayEvidence, options: { requireClosed?: boolean; worker?: { attempts: number | null; servedModels?: readonly string[] } } = {}): GatewayFindings {
  const problems: string[] = [];
  const notes: string[] = [];
  const result = (): GatewayFindings => ({ corroborated: problems.length === 0, problems, notes, limitations: GATEWAY_LIMITATIONS });
  if (evidence.state === "absent") {
    problems.push("gateway_journal_absent: no independent record of the worker's provider requests exists");
    return result();
  }
  if (evidence.state === "corrupt") {
    problems.push(`gateway_journal_corrupt: ${evidence.reason}`);
    return result();
  }
  const pinned = evidence.header.pinned as { provider?: unknown; model?: unknown } | undefined;
  if (pinned?.provider !== PINNED_PROVIDER || pinned?.model !== PINNED_MODEL) problems.push("gateway_not_pinned: the journal was not recorded for github_copilot / gpt-6-luna");
  if (evidence.strayTemp) problems.push("gateway_journal_write_interrupted: a leftover temporary journal shows a record was being written");
  if ((options.requireClosed ?? true) && !evidence.closed) problems.push("gateway_not_closed: the gateway never recorded its closure, so requests may have been in flight");
  const inference = evidence.inference;
  if (inference.started === 0) problems.push("gateway_no_inference: no model request reached the gateway");
  if (inference.unmatchedStarts.length > 0) problems.push(`gateway_incomplete_exchange: exchange(s) ${inference.unmatchedStarts.join(", ")} started but never completed`);
  if (evidence.violations > 0) problems.push(`gateway_violation: ${evidence.violations} violation record(s), including a served-model or deadline violation`);
  if (inference.wrongServedModel) problems.push(`gateway_wrong_served_model: the provider reported ${inference.servedModels.join(", ")}, not ${PINNED_MODEL}`);
  if (inference.missingServedModel) problems.push("gateway_missing_served_model: a completed exchange reported no served model");
  if (inference.started > 0 && inference.completedOk === 0) problems.push("gateway_no_complete_exchange: no model request completed");
  if (evidence.deniedTruncated) problems.push("gateway_denied_records_truncated: refused requests exceeded the recorded cap, so counts are inexact");
  if (evidence.deniedTargets.length > 0) notes.push(`refused: ${evidence.deniedTargets.join(", ")}`);
  const failed = Object.entries(inference.otherOutcomes).map(([outcome, count]) => `${count} ${outcome}`);
  if (failed.length > 0) notes.push(`non-complete exchanges: ${failed.join(", ")}`);

  const worker = options.worker;
  if (worker !== undefined) {
    if (worker.attempts === null) problems.push("worker_report_missing: the worker reported no provider request count to cross-check");
    else {
      const accounted = inference.started + inference.deniedInference;
      if (worker.attempts !== accounted) problems.push(`worker_report_contradicts_gateway: the worker reports ${worker.attempts} provider attempt(s), the gateway accounted for ${accounted}`);
    }
    for (const model of worker.servedModels ?? []) if (model !== PINNED_MODEL) problems.push(`worker_reports_other_model: ${model}`);
  }
  return result();
}
