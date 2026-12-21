import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../engine/fs-util.ts";
import { acquireLock } from "../github/lock.ts";
import type { WorkerIdentity, WorkerMarkers } from "./process-identity.ts";
import type { SessionObservation } from "./session-lookup.ts";
import { AuthorizationError, type ApprovedScope, type RepairAuthorization } from "./policy.ts";
import { canonicalJson, isRecord, sha256Hex } from "./util.ts";

export type LedgerPhase = "authorized" | "launch_intended" | "launched" | "exited" | "validated" | "settled";

export type Disposition =
  | "accepted_for_verification"
  | "rejected_scope_violation"
  | "rejected_unguarded"
  | "rejected_sandbox_degraded"
  | "rejected_incomplete_run"
  | "escalated_to_human"
  | "never_launched"
  | "abandoned";

export type RecoveryAction =
  | "already_settled"
  | "wait_for_worker"
  | "terminate_worker_then_reassess"
  | "accept_for_verification"
  | "reject_and_discard"
  | "escalate_human";

export type RecoveryDecisionRecord = { action: RecoveryAction; reasons: string[]; suggestedDisposition: Disposition | null; decidedAt: string };

export type ValidationRecord = { outcome: "passed" | "failed" | "indeterminate"; at: string; violationCount: number; incompleteCount: number; stateDigest: string };

export type RepairLedgerEntry = {
  schemaVersion: 1;
  repairId: string;
  planDigest: string;
  authorization: RepairAuthorization;
  repository: string;
  baseSha: string;
  scope: ApprovedScope;
  baseline: { file: string; digest: string };
  tirion: { sessionAlias: string | null; sessionId: string | null; version: string | null };
  worker: {
    markers: WorkerMarkers | null;
    identity: WorkerIdentity | null;
    launchedAt: string | null;
    deadlineAt: string | null;
    exit: { code: number | null; signal: string | null; observedAt: string } | null;
  };
  artifacts: { resultFile: string | null; jsonlFile: string | null; hookAuditPath: string | null; auditNonce: string | null; settingsFile: string | null; hooksFile: string | null };
  session: { lastObserved: SessionObservation | null };
  validation: ValidationRecord | null;
  recovery: { lastDecision: RecoveryDecisionRecord | null; history: RecoveryDecisionRecord[] };
  /** One launch per repair in this phase. A continuation is a later milestone and would need its own explicit decision. */
  invocation: { count: number; max: 1; continuationAllowed: false };
  phase: LedgerPhase;
  disposition: { value: Disposition; reason: string; at: string } | null;
  createdAt: string;
  updatedAt: string;
  sequence: number;
};

export class LedgerCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerCorruptError";
  }
}

export class LedgerStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerStateError";
  }
}

const FORMAT = "redline-repair-ledger";
const REPAIR_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PHASES: readonly LedgerPhase[] = ["authorized", "launch_intended", "launched", "exited", "validated", "settled"];
const MAX_HISTORY = 50;

/** Allowed phase changes. A repair only moves forward; `settled` is final and is reachable from every earlier phase. */
const TRANSITIONS: Record<LedgerPhase, readonly LedgerPhase[]> = {
  authorized: ["launch_intended", "settled"],
  launch_intended: ["launched", "settled"],
  launched: ["exited", "validated", "settled"],
  exited: ["validated", "settled"],
  validated: ["settled"],
  settled: []
};

export function repairLedgerPath(runDir: string, repairId: string): string {
  if (!REPAIR_ID.test(repairId)) throw new LedgerStateError(`repair id "${repairId}" must be 1-64 letters, digits, ".", "_" or "-"`);
  return join(runDir, "repair", `${repairId}.ledger.json`);
}

type Stored = { format: typeof FORMAT; version: 1; sequence: number; savedAt: string; entry: RepairLedgerEntry; digest: string };

const digestOf = (stored: Omit<Stored, "digest">): string => sha256Hex(canonicalJson(stored));

export type LedgerInspection =
  | { state: "ok"; entry: RepairLedgerEntry; strayTemp: boolean }
  | { state: "missing"; strayTemp: boolean }
  | { state: "corrupt"; reason: string; strayTemp: boolean };

function validateEntryShape(entry: unknown): string | null {
  if (!isRecord(entry)) return "entry is not an object";
  if (entry.schemaVersion !== 1) return "unsupported entry schema";
  if (typeof entry.repairId !== "string" || !REPAIR_ID.test(entry.repairId)) return "invalid repair id";
  for (const key of ["planDigest", "repository", "baseSha", "createdAt", "updatedAt"] as const) if (typeof entry[key] !== "string" || entry[key] === "") return `missing ${key}`;
  if (!PHASES.includes(entry.phase as LedgerPhase)) return "invalid phase";
  if (typeof entry.sequence !== "number") return "missing sequence";
  if (!isRecord(entry.authorization) || entry.authorization.planDigest !== entry.planDigest || entry.authorization.suppliedDigest !== entry.planDigest) return "authorization does not match the plan digest";
  if (!isRecord(entry.scope) || !Array.isArray(entry.scope.editable) || entry.scope.editable.length === 0) return "missing scope";
  if (!isRecord(entry.baseline) || typeof entry.baseline.file !== "string" || typeof entry.baseline.digest !== "string") return "missing baseline reference";
  for (const key of ["tirion", "worker", "artifacts", "session", "recovery", "invocation"] as const) if (!isRecord(entry[key])) return `missing ${key}`;
  if ((entry.phase === "settled") !== (entry.disposition !== null && entry.disposition !== undefined)) return "disposition and phase disagree";
  return null;
}

/** Reads a ledger without taking its lock. A file that is truncated, edited or from another repair is `corrupt`, never trusted. */
export function inspectLedger(path: string, expectedRepairId?: string): LedgerInspection {
  const strayTemp = existsSync(`${path}.tmp`);
  if (!existsSync(path)) return { state: "missing", strayTemp };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return { state: "corrupt", reason: `unreadable: ${(error as Error).message}`, strayTemp };
  }
  if (text.trim() === "") return { state: "corrupt", reason: "empty file", strayTemp };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { state: "corrupt", reason: `not valid JSON (${(error as Error).message})`, strayTemp };
  }
  if (!isRecord(parsed) || parsed.format !== FORMAT || parsed.version !== 1 || typeof parsed.digest !== "string" || typeof parsed.sequence !== "number" || typeof parsed.savedAt !== "string") {
    return { state: "corrupt", reason: "not a Redline repair ledger", strayTemp };
  }
  const { digest, ...rest } = parsed as Stored;
  if (digestOf(rest) !== digest) return { state: "corrupt", reason: "digest mismatch (torn or edited write)", strayTemp };
  const problem = validateEntryShape(parsed.entry);
  if (problem !== null) return { state: "corrupt", reason: problem, strayTemp };
  const entry = parsed.entry as RepairLedgerEntry;
  if (entry.sequence !== parsed.sequence) return { state: "corrupt", reason: "sequence mismatch", strayTemp };
  if (expectedRepairId !== undefined && entry.repairId !== expectedRepairId) return { state: "corrupt", reason: `belongs to repair ${entry.repairId}, not ${expectedRepairId}`, strayTemp };
  return { state: "ok", entry, strayTemp };
}

export type CreateLedgerInput = {
  repairId: string;
  planDigest: string;
  authorization: RepairAuthorization;
  repository: string;
  baseSha: string;
  scope: ApprovedScope;
  baseline: { file: string; digest: string };
  now?: () => Date;
};

/**
 * The durable record of one repair attempt. Every change is validated against the phase machine and persisted (temp file, fsync,
 * rename, with a content digest) before the call returns, so a caller records its intent *before* acting on it. The ledger holds
 * the repair's process lock while open; a lock left by a dead process is taken over, as the watcher's is.
 */
export class RepairLedger {
  readonly path: string;
  #entry: RepairLedgerEntry;
  readonly #release: () => void;
  readonly #now: () => Date;

  private constructor(path: string, entry: RepairLedgerEntry, release: () => void, now: () => Date) {
    this.path = path;
    this.#entry = entry;
    this.#release = release;
    this.#now = now;
  }

  /** Creates a new ledger. It refuses to replace an existing one: a second ledger for a repair would be a second repair. */
  static create(path: string, input: CreateLedgerInput): RepairLedger {
    if (!REPAIR_ID.test(input.repairId)) throw new LedgerStateError(`repair id "${input.repairId}" is invalid`);
    if (input.authorization.planDigest !== input.planDigest || input.authorization.suppliedDigest !== input.planDigest) {
      throw new AuthorizationError("the authorization is not for this plan digest");
    }
    mkdirSync(dirname(path), { recursive: true });
    const release = acquireLock(`${path}.lock`);
    try {
      if (existsSync(path) || existsSync(`${path}.tmp`)) throw new LedgerStateError(`a ledger already exists at ${path}; a repair is never created twice`);
      const now = (input.now ?? (() => new Date()))();
      const stamp = now.toISOString();
      const entry: RepairLedgerEntry = {
        schemaVersion: 1,
        repairId: input.repairId,
        planDigest: input.planDigest,
        authorization: input.authorization,
        repository: input.repository,
        baseSha: input.baseSha,
        scope: input.scope,
        baseline: input.baseline,
        tirion: { sessionAlias: null, sessionId: null, version: null },
        worker: { markers: null, identity: null, launchedAt: null, deadlineAt: null, exit: null },
        artifacts: { resultFile: null, jsonlFile: null, hookAuditPath: null, auditNonce: null, settingsFile: null, hooksFile: null },
        session: { lastObserved: null },
        validation: null,
        recovery: { lastDecision: null, history: [] },
        invocation: { count: 0, max: 1, continuationAllowed: false },
        phase: "authorized",
        disposition: null,
        createdAt: stamp,
        updatedAt: stamp,
        sequence: 0
      };
      const ledger = new RepairLedger(path, entry, release, input.now ?? (() => new Date()));
      ledger.#persist(entry);
      return ledger;
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Opens an existing ledger. Throws `LedgerCorruptError` for anything that is not a complete, self-consistent ledger. */
  static open(path: string, options: { expectedRepairId?: string; now?: () => Date } = {}): RepairLedger {
    const release = acquireLock(`${path}.lock`);
    try {
      const inspection = inspectLedger(path, options.expectedRepairId);
      if (inspection.state === "missing") throw new LedgerCorruptError(`no ledger at ${path}`);
      if (inspection.state === "corrupt") throw new LedgerCorruptError(`${path}: ${inspection.reason}`);
      return new RepairLedger(path, inspection.entry, release, options.now ?? (() => new Date()));
    } catch (error) {
      release();
      throw error;
    }
  }

  get entry(): Readonly<RepairLedgerEntry> {
    return this.#entry;
  }

  close(): void {
    this.#release();
  }

  #persist(next: RepairLedgerEntry): void {
    const sequence = next.sequence;
    const body: Omit<Stored, "digest"> = { format: FORMAT, version: 1, sequence, savedAt: this.#now().toISOString(), entry: next };
    writeFileAtomic(this.path, JSON.stringify({ ...body, digest: digestOf(body) }));
    this.#entry = next;
  }

  #update(change: (draft: RepairLedgerEntry) => void, options: { phase?: LedgerPhase } = {}): void {
    if (this.#entry.phase === "settled") throw new LedgerStateError("the repair is settled; its ledger is final");
    const draft = structuredClone(this.#entry);
    if (options.phase !== undefined) {
      if (!TRANSITIONS[draft.phase].includes(options.phase)) throw new LedgerStateError(`cannot go from ${draft.phase} to ${options.phase}`);
      draft.phase = options.phase;
    }
    change(draft);
    draft.sequence = this.#entry.sequence + 1;
    draft.updatedAt = this.#now().toISOString();
    this.#persist(draft);
  }

  /** Written before the worker is spawned. After this call a crash leaves a trace that a launch may have happened. */
  recordLaunchIntent(input: {
    sessionAlias: string;
    markers: WorkerMarkers;
    resultFile: string;
    jsonlFile: string;
    hookAuditPath: string;
    auditNonce: string;
    settingsFile: string;
    hooksFile: string;
    deadlineAt: string;
    tirionVersion: string | null;
  }): void {
    if (this.#entry.invocation.count >= this.#entry.invocation.max) throw new LedgerStateError("this repair has already used its one worker launch");
    this.#update(
      (draft) => {
        draft.invocation.count += 1;
        draft.tirion.sessionAlias = input.sessionAlias;
        draft.tirion.version = input.tirionVersion;
        draft.worker.markers = input.markers;
        draft.worker.deadlineAt = input.deadlineAt;
        draft.artifacts = {
          resultFile: input.resultFile,
          jsonlFile: input.jsonlFile,
          hookAuditPath: input.hookAuditPath,
          auditNonce: input.auditNonce,
          settingsFile: input.settingsFile,
          hooksFile: input.hooksFile
        };
      },
      { phase: "launch_intended" }
    );
  }

  recordLaunched(input: { identity: WorkerIdentity; launchedAt: string }): void {
    this.#update(
      (draft) => {
        draft.worker.identity = input.identity;
        draft.worker.launchedAt = input.launchedAt;
      },
      { phase: "launched" }
    );
  }

  /** Records the real Tirion process (a child of the launcher) once it has been seen. */
  recordActualProcess(actual: NonNullable<WorkerIdentity["actual"]>): void {
    this.#update((draft) => {
      if (draft.worker.identity === null) throw new LedgerStateError("no launcher identity is recorded yet");
      draft.worker.identity.actual = actual;
    });
  }

  recordSession(observation: SessionObservation): void {
    this.#update((draft) => {
      draft.session.lastObserved = observation;
      if (observation.lookup === "found" && observation.sessionId !== undefined && draft.tirion.sessionId === null) draft.tirion.sessionId = observation.sessionId;
    });
  }

  recordExit(exit: { code: number | null; signal: string | null; observedAt: string }): void {
    this.#update(
      (draft) => {
        draft.worker.exit = exit;
      },
      { phase: "exited" }
    );
  }

  /** Records a validation. From `launched` or `exited` it also advances the phase; a recovery may validate a worker whose exit was never seen. */
  recordValidation(record: ValidationRecord): void {
    const advance = this.#entry.phase === "launched" || this.#entry.phase === "exited";
    this.#update(
      (draft) => {
        draft.validation = record;
      },
      advance ? { phase: "validated" } : {}
    );
  }

  recordRecoveryDecision(decision: RecoveryDecisionRecord): void {
    this.#update((draft) => {
      draft.recovery.lastDecision = decision;
      draft.recovery.history = [...draft.recovery.history, decision].slice(-MAX_HISTORY);
    });
  }

  settle(disposition: Disposition, reason: string): void {
    if (disposition === "accepted_for_verification") {
      throw new LedgerStateError("cannot accept worker evidence without independently established integrity and provider-request completeness");
    }
    this.#update(
      (draft) => {
        draft.disposition = { value: disposition, reason, at: this.#now().toISOString() };
      },
      { phase: "settled" }
    );
  }
}
