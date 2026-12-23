import { resultRejections } from "./launch.ts";
import { assessBrokerJournal, brokerFindings, type BrokerEvidence } from "./broker-evidence.ts";
import { inspectLedger, type Disposition, type LedgerInspection, type RecoveryAction, type RecoveryDecisionRecord, type RepairLedger } from "./ledger.ts";
import { pathKey } from "./paths.ts";
import { analyzeWorkerProcesses, type ProcessEvidence, type ProcessInspector } from "./process-identity.ts";
import { assessCompletion, assessGuardAudit, assessJsonl, assessResultFile, type GuardAuditAssessment, type JsonlAssessment, type ResultAssessment } from "./run-evidence.ts";
import type { SessionLookup, SessionObservation } from "./session-lookup.ts";
import type { SnapshotLimits } from "./snapshot.ts";
import { loadBaseline, validateWorktree, type ValidationResult } from "./validator.ts";

/** Everything recovery looks at. Each field is gathered independently, and a failure to gather one is itself evidence. */
export type RecoveryEvidence = {
  now: string;
  ledger: LedgerInspection;
  processes: { ok: true; evidence: ProcessEvidence } | { ok: false; error: string };
  /** `null` when no session alias was ever recorded, so there was nothing to ask about. */
  session: SessionObservation | null;
  result: ResultAssessment;
  jsonl: JsonlAssessment;
  exitStatus: number | null;
  audit: GuardAuditAssessment | null;
  worktree: { ok: true; validation: ValidationResult; stable: boolean } | { ok: false; error: string };
  /** The broker journal, when the repair ran through the brokered path. Absent for ledger-only evidence. */
  broker?: BrokerEvidence;
};

export type RecoveryDecision = {
  action: RecoveryAction;
  reasons: string[];
  suggestedDisposition: Disposition | null;
  /** Always false in this phase: no continuation is ever decided automatically. */
  continuationAllowed: false;
  /** Pids Redline believes belong to the worker. A later phase may be asked to terminate them; this phase never does. */
  workerPids: number[];
};

/** How long past its deadline a worker may still be running before recovery asks for it to be terminated. */
export const DEADLINE_GRACE_MS = 30_000;

const summarizeViolations = (validation: ValidationResult): string =>
  `${validation.violations.length} violation(s): ${validation.violations.slice(0, 5).map((violation) => `${violation.kind}${violation.path ? ` ${violation.path}` : ""}`).join(", ")}${validation.violations.length > 5 ? ", …" : ""}`;

/**
 * The recovery rules, in order. Deterministic and side-effect free. Anything unknown, inconsistent or ambiguous is `escalate_human`;
 * a stale session record, a timeout or a missing process is never taken as proof that the worker stopped; and no branch decides
 * to continue or resume. The worker pids it reports are for a later phase to act on.
 */
export function decideRecovery(evidence: RecoveryEvidence, options: { deadlineGraceMs?: number } = {}): RecoveryDecision {
  const reasons: string[] = [];
  let workerPids: number[] = [];
  const decide = (action: RecoveryAction, suggestedDisposition: Disposition | null): RecoveryDecision => ({ action, reasons, suggestedDisposition, continuationAllowed: false, workerPids });
  const escalate = (disposition: Disposition | null = "escalated_to_human"): RecoveryDecision => decide("escalate_human", disposition);

  // 0. The ledger is the root of trust. Without a whole, self-consistent one nothing else can be interpreted.
  const ledger = evidence.ledger;
  if (ledger.state === "missing") {
    reasons.push("ledger_missing: there is no record of this repair");
    return escalate(null);
  }
  if (ledger.state === "corrupt") {
    reasons.push(`ledger_corrupt: ${ledger.reason}`);
    return escalate(null);
  }
  const entry = ledger.entry;
  if (ledger.strayTemp) reasons.push("ledger_write_interrupted: a leftover temporary file shows a ledger write did not finish");

  // 1. Already final.
  if (entry.phase === "settled") {
    reasons.push(`already settled as ${entry.disposition?.value ?? "unknown"}`);
    if (entry.disposition?.value === "accepted_for_verification") {
      reasons.push("legacy_acceptance_untrusted: evidence integrity and provider-request completeness were not independently established");
      return decide("already_settled", null);
    }
    return decide("already_settled", entry.disposition?.value ?? null);
  }

  // 1b. The broker journal, when there is one. It can only add reasons or stop the interpretation; it never makes anything acceptable.
  const broker = brokerFindings(evidence.broker);
  reasons.push(...broker.reasons);
  if (broker.fatal) return escalate();

  // 2. Process identity. A live worker is never second-guessed by file evidence.
  if (!evidence.processes.ok) {
    reasons.push(`process_table_unreadable: ${evidence.processes.error}`);
    return escalate();
  }
  const processes = evidence.processes.evidence;
  if (processes.launcher === "unverifiable" || processes.actual === "unverifiable") {
    reasons.push("process_identity_unverifiable: a recorded pid is alive but its command line cannot be read");
    return escalate();
  }
  if (processes.launcher === "mismatch" || processes.actual === "mismatch") {
    reasons.push("process_identity_contradictory: a recorded pid has the recorded start time but a different program or command line");
    return escalate();
  }
  for (const other of processes.notTheWorker) reasons.push(`pid_reuse: pid ${other.pid} now belongs to a different process (${other.name}); it is not the worker and is left alone`);
  const live = [...processes.live, ...processes.orphans];
  workerPids = [...new Set([...live, ...processes.descendants].map((info) => info.pid))];
  const worktree = evidence.worktree;
  if (live.length > 0 || processes.descendants.length > 0) {
    if (processes.orphans.length > 0 && processes.live.length === 0) reasons.push("orphaned_worker: a Tirion process with this launch's markers is running without its recorded launcher");
    if (live.length === 0) reasons.push("worker_descendants_running: processes spawned by the worker are still running");
    if (entry.phase === "authorized" || entry.phase === "launch_intended") reasons.push("ledger_lags_process: a worker is running but the ledger does not record it as launched");
    const deadline = entry.worker.deadlineAt === null ? null : Date.parse(entry.worker.deadlineAt);
    const overdue = deadline !== null && Date.parse(evidence.now) > deadline + (options.deadlineGraceMs ?? DEADLINE_GRACE_MS);
    if (worktree.ok && worktree.validation.status === "failed") {
      reasons.push(`worker_alive_with_scope_violations: ${summarizeViolations(worktree.validation)}`);
      return decide("terminate_worker_then_reassess", "rejected_scope_violation");
    }
    if (overdue || deadline === null) {
      reasons.push(deadline === null ? "worker_alive_without_a_recorded_deadline" : "deadline_passed_worker_still_alive: a timeout is not proof of exit");
      return decide("terminate_worker_then_reassess", null);
    }
    reasons.push("worker_process_alive");
    return decide("wait_for_worker", null);
  }

  // 3. No worker process is alive. What happened?
  if (ledger.strayTemp) {
    reasons.push("ledger_write_ambiguous: a ledger transition may have been lost, so the recorded state cannot be taken at face value");
    return escalate();
  }
  if (entry.phase === "authorized") {
    if (worktree.ok && worktree.validation.status === "passed" && worktree.validation.noChanges && worktree.stable && evidence.session?.lookup !== "found") {
      reasons.push("no_launch_recorded: the repair was authorized but never launched; a launch needs fresh authorization");
      return escalate("never_launched");
    }
    reasons.push("worktree_or_session_changed_without_a_recorded_launch");
    return escalate();
  }

  const session = evidence.session;
  if (session === null) {
    reasons.push("session_not_queried: no session alias is recorded");
    return escalate();
  }
  if (session.lookup === "error") {
    reasons.push(`session_lookup_failed: ${session.error ?? "unknown"}`);
    return escalate();
  }
  const markers = entry.worker.markers;
  if (session.lookup === "not_found") {
    const nothingObserved = evidence.result.state === "missing" && evidence.jsonl.state === "missing" && worktree.ok && worktree.validation.status === "passed" && worktree.validation.noChanges && worktree.stable;
    if (entry.phase === "launch_intended" && nothingObserved) {
      reasons.push("no_launch_detected: launch intent was recorded, but no process, session, output or worktree change exists");
      return escalate("never_launched");
    }
    reasons.push("unknown_session_id: Tirion has no session with the recorded alias; an unknown session is never resumed or recreated automatically");
    return escalate();
  }
  if (entry.tirion.sessionId !== null && session.sessionId !== entry.tirion.sessionId) {
    reasons.push("session_id_mismatch: the alias now names a different session than the one recorded");
    return escalate();
  }
  if (session.alias !== undefined && session.alias !== entry.tirion.sessionAlias) {
    reasons.push("session_alias_mismatch");
    return escalate();
  }
  if (session.cwd !== undefined && markers !== null && pathKey(session.cwd) !== pathKey(markers.cwd)) {
    reasons.push("session_cwd_mismatch: the session ran in a different directory than the worktree");
    return escalate();
  }

  if (!worktree.ok) {
    reasons.push(`worktree_state_unreadable: ${worktree.error}`);
    return escalate();
  }
  const validation = worktree.validation;
  if (validation.status === "failed") {
    reasons.push(`scope_violation: ${summarizeViolations(validation)}`);
    return decide("reject_and_discard", "rejected_scope_violation");
  }
  if (validation.status === "indeterminate") {
    reasons.push(`worktree_state_incomplete: ${validation.incomplete.slice(0, 3).join("; ")}`);
    return escalate();
  }
  if (!worktree.stable) {
    reasons.push("worktree_changing_without_a_live_worker: the worktree changed between two inspections although no worker process was found");
    return escalate();
  }

  const completion = assessCompletion({ exitStatus: evidence.exitStatus, result: evidence.result, jsonl: evidence.jsonl, expectedSessionId: entry.tirion.sessionId ?? session.sessionId ?? null });
  if (evidence.result.state === "ok" && evidence.result.result.sandboxDegraded) {
    reasons.push("sandbox_degraded: the worker's commands ran without OS confinement");
    return decide("reject_and_discard", "rejected_sandbox_degraded");
  }
  if (!completion.complete) {
    for (const problem of completion.problems) reasons.push(`incomplete_run: ${problem}`);
    if (session.status === "running") reasons.push("stale_running_session: Tirion still reports the session as running but no worker process exists; this is not treated as stopped or finished");
    reasons.push("continuation_not_enabled: resuming a worker is not permitted in this phase");
    return escalate("rejected_incomplete_run");
  }
  const result = (evidence.result as Extract<ResultAssessment, { state: "ok" }>).result;
  if (result.modelEvidenceProblems.length > 0) {
    reasons.push(...result.modelEvidenceProblems.map((problem) => `model_evidence: ${problem}`));
    return escalate();
  }
  const rejections = resultRejections(result);
  if (rejections.length > 0) {
    reasons.push(...rejections);
    return decide("reject_and_discard", "rejected_unguarded");
  }
  if (evidence.audit === null || !evidence.audit.guarded) {
    reasons.push("unguarded_run: the guard hook's audit does not show it ran for the whole session");
    for (const problem of evidence.audit?.problems ?? ["no audit was assessed"]) reasons.push(`audit: ${problem}`);
    return decide("reject_and_discard", "rejected_unguarded");
  }
  if (session.status === "running") {
    reasons.push("session_status_contradicts_completion: the run finished but the session still says running");
    return escalate();
  }
  if (!completion.successful) {
    reasons.push(`worker_unsuccessful: ${result.exitClassification} (${result.outcomeStatus}${result.outcomeReason ? `, ${result.outcomeReason}` : ""})`);
    reasons.push("continuation_not_enabled: resuming a worker is not permitted in this phase");
    return escalate("rejected_incomplete_run");
  }
  if (validation.noChanges) {
    reasons.push("worker_made_no_changes: the run succeeded but the worktree is unchanged");
    return escalate();
  }
  reasons.push("evidence_integrity_unverified: worker and supervisor evidence do not have an independently enforced OS trust boundary");
  reasons.push("provider_request_completeness_unverified: no independent exhaustive request journal is available");
  return escalate();
}

export type RecoveryDeps = {
  ledgerPath: string;
  inspector: ProcessInspector;
  sessions: SessionLookup;
  expectedRepairId?: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Pause between the two worktree inspections that prove the tree is not changing. */
  stabilityWindowMs?: number;
  limits?: SnapshotLimits;
  /** The broker journal of a brokered repair, if one exists. Read-only: recovery never applies anything from it. */
  brokerJournalPath?: string;
};

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Collects every kind of evidence. A source that cannot be read becomes an explicit failure in the evidence, never a default. */
export async function gatherRecoveryEvidence(deps: RecoveryDeps): Promise<RecoveryEvidence> {
  const now = (deps.now ?? (() => new Date()))();
  const ledger = inspectLedger(deps.ledgerPath, deps.expectedRepairId);
  const empty: RecoveryEvidence = {
    now: now.toISOString(),
    ledger,
    processes: { ok: false, error: "not gathered" },
    session: null,
    result: { state: "missing" },
    jsonl: { state: "missing" },
    exitStatus: null,
    audit: null,
    worktree: { ok: false, error: "not gathered" }
  };
  if (ledger.state !== "ok") return empty;
  const entry = ledger.entry;

  let processes: RecoveryEvidence["processes"];
  try {
    const snapshot = await deps.inspector.list();
    processes = {
      ok: true,
      evidence: entry.worker.markers === null
        ? { launcher: "not_recorded", actual: "not_recorded", live: [], descendants: [], orphans: [], notTheWorker: [] }
        : analyzeWorkerProcesses(snapshot, entry.worker.identity, entry.worker.markers)
    };
  } catch (error) {
    processes = { ok: false, error: (error as Error).message };
  }

  let session: SessionObservation | null = null;
  if (entry.tirion.sessionAlias !== null) {
    try {
      session = await deps.sessions.show(entry.tirion.sessionAlias);
    } catch (error) {
      session = { lookup: "error", observedAt: now.toISOString(), error: (error as Error).message };
    }
  }

  const result = assessResultFile(entry.artifacts.resultFile);
  const jsonl = assessJsonl(entry.artifacts.jsonlFile);
  const audit = entry.artifacts.hookAuditPath === null ? null : assessGuardAudit({ path: entry.artifacts.hookAuditPath, nonce: entry.artifacts.auditNonce, expectedToolCalls: result.state === "ok" ? result.result.toolCalls : null });

  let worktree: RecoveryEvidence["worktree"];
  try {
    const baseline = loadBaseline(entry.baseline.file, entry.baseline.digest);
    const first = validateWorktree({ worktree: baseline.worktree, baseline, scope: entry.scope, ...(deps.limits ? { limits: deps.limits } : {}) });
    await (deps.sleep ?? defaultSleep)(deps.stabilityWindowMs ?? 1_000);
    const second = validateWorktree({ worktree: baseline.worktree, baseline, scope: entry.scope, ...(deps.limits ? { limits: deps.limits } : {}) });
    worktree = { ok: true, validation: second, stable: first.stateDigest !== "" && first.stateDigest === second.stateDigest && first.status === second.status };
  } catch (error) {
    worktree = { ok: false, error: (error as Error).message };
  }

  const broker = assessBrokerJournal(deps.brokerJournalPath);
  return { now: now.toISOString(), ledger, processes, session, result, jsonl, exitStatus: entry.worker.exit?.code ?? null, audit, worktree, broker };
}

/** Records a decision without settling the repair. It terminates nothing and resumes nothing. */
export function applyRecoveryDecision(ledger: RepairLedger, decision: RecoveryDecision, evidence: RecoveryEvidence): void {
  if (decision.action === "accept_for_verification" || decision.suggestedDisposition === "accepted_for_verification") {
    throw new Error("cannot accept worker evidence without independently established integrity and provider-request completeness");
  }
  const record: RecoveryDecisionRecord = { action: decision.action, reasons: decision.reasons, suggestedDisposition: decision.suggestedDisposition, decidedAt: evidence.now };
  if (evidence.session !== null) ledger.recordSession(evidence.session);
  if (evidence.worktree.ok) {
    const v = evidence.worktree.validation;
    ledger.recordValidation({ outcome: v.status, at: v.checkedAt, violationCount: v.violations.length, incompleteCount: v.incomplete.length, stateDigest: v.stateDigest });
  }
  ledger.recordRecoveryDecision(record);
}
