// Safety foundations for the future Tirion repair worker (Phase 1). Nothing here starts a worker.
export { authorizeRepair, authorizeScope, computePlanDigest, isWorkerProtectedPath, repairEligibilityProblems, AuthorizationError, ScopeError } from "./policy.ts";
export type { ApprovedScope, RepairAuthorization, ScopeLimits } from "./policy.ts";
export { captureBaseline, loadBaseline, saveBaseline, validateWorktree, BaselineError } from "./validator.ts";
export type { ValidationResult, Violation, ViolationKind, WorktreeBaseline } from "./validator.ts";
export { inspectLedger, repairLedgerPath, RepairLedger, LedgerCorruptError, LedgerStateError } from "./ledger.ts";
export type { Disposition, LedgerInspection, LedgerPhase, RecoveryAction, RepairLedgerEntry } from "./ledger.ts";
export { analyzeWorkerProcesses, recordProcess, verifyRecordedProcess, SystemProcessInspector } from "./process-identity.ts";
export type { ProcessEvidence, ProcessInfo, ProcessInspector, WorkerIdentity, WorkerMarkers } from "./process-identity.ts";
export { applyRecoveryDecision, decideRecovery, gatherRecoveryEvidence, DEADLINE_GRACE_MS } from "./recovery.ts";
export type { RecoveryDecision, RecoveryEvidence } from "./recovery.ts";
export { assessCompletion, assessGuardAudit, assessJsonl, assessResultFile } from "./run-evidence.ts";
export { TirionCliSessionLookup, parseSessionShow } from "./session-lookup.ts";
export type { SessionLookup, SessionObservation } from "./session-lookup.ts";
export { buildHooksConfig, buildTirionSettings, extractProviderSettings, guardScriptPath, verifyHooksConfig, verifyTirionSettings } from "./settings.ts";
export { buildWorkerEnv, buildWorkerLaunch, resultRejections, verifyLaunchSpec, WORKER_ENV_ALLOWLIST, LaunchError } from "./launch.ts";
export { decideToolCall, handleHookEvent, EXACT_SHELL_COMMANDS } from "./guard/guard-core.ts";
export {
  authorizeVerifiedRepairHandoff,
  createRepairHandoffFromCheckpoint,
  createVerifiedRepairHandoff,
  persistVerifiedRepairHandoff,
  readVerifiedRepairHandoff,
  repairAuthorizationPath,
  repairHandoffPath,
  RepairHandoffError
} from "./handoff.ts";
export type { RepairAuthorizationRecord, VerifiedRepairHandoff } from "./handoff.ts";
// Brokered writes (Windows). Nothing here launches Tirion or accepts a repair.
export { encodeProposalFrame, parseProposalFrame, preflightReplacement, ProposalError } from "./proposal.ts";
export { BrokerJournal, inspectJournal, JournalError } from "./broker-journal.ts";
export { changedLineCount, RepairBroker, BrokerError } from "./broker.ts";
export type { BrokerConfig, BrokerRecovery, ProposalDecision, TrustedBaselineFile } from "./broker.ts";
export { assessBrokerJournal, brokerFindings } from "./broker-evidence.ts";
export type { BrokerEvidence } from "./broker-evidence.ts";
export { harvestWorkerChanges } from "./harvest.ts";
export { ensureNativeHelper, inspectFile, replaceFile, NativeError } from "./winnative.ts";
export { buildContainerEnv, createSourceSnapshot, prepareWorkerLayout, removeWorkerLayout, runWorkerInContainer, supervisorExposure, SandboxError } from "./sandbox.ts";
export type { WorkerLayout } from "./sandbox.ts";
export { ACCEPTANCE_BLOCKERS, recoverBrokeredRepair, runBrokeredRepair } from "./supervisor.ts";
export type { BrokeredRepairInput, BrokeredRepairResult } from "./supervisor.ts";
