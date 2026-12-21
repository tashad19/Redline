import { spawnSync } from "node:child_process";
import { isRecord } from "./util.ts";

export type SessionObservation = {
  lookup: "found" | "not_found" | "error";
  observedAt: string;
  alias?: string;
  sessionId?: string;
  /** Tirion's own `status` (for example `running`, `completed`, `cancelled`). A `running` status is a claim, not proof of a live process. */
  status?: string;
  lastTurnOutcome?: { status: string; reason?: string } | null;
  resumeAvailable?: boolean;
  endedAt?: string | null;
  lastActivityAt?: string | null;
  cwd?: string;
  error?: string;
};

/** Looks up a session by the alias Redline chose. It never resumes or creates one. */
export interface SessionLookup {
  show(alias: string): Promise<SessionObservation>;
}

export type ExecResult = { status: number | null; stdout: string; stderr: string; error?: string };
export type Exec = (command: string, args: readonly string[]) => ExecResult;

/**
 * Parses the documented `tirion sessions show <id> --json` envelope as observed in Phase 0:
 * `{schema:1, command:"sessions.show", data:{metadata:{id, alias, status, last_turn_outcome, resume_available, ended_at, cwd, ...}}}`
 * on success (exit 0), and `{error:{kind:"not_found"}}` with exit 3 when no session has that alias.
 */
export function parseSessionShow(alias: string, result: ExecResult, now: Date): SessionObservation {
  const observedAt = now.toISOString();
  if (result.error !== undefined) return { lookup: "error", observedAt, error: result.error };
  const text = result.stdout.trim() !== "" ? result.stdout : result.stderr;
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    return { lookup: "error", observedAt, error: `unparseable output (exit ${String(result.status)})` };
  }
  if (!isRecord(envelope)) return { lookup: "error", observedAt, error: "output is not a JSON object" };
  if (isRecord(envelope.error)) {
    if (envelope.error.kind === "not_found" || result.status === 3) return { lookup: "not_found", observedAt, alias };
    return { lookup: "error", observedAt, error: String(envelope.error.message ?? "unknown error") };
  }
  const metadata = isRecord(envelope.data) && isRecord(envelope.data.metadata) ? envelope.data.metadata : null;
  if (result.status !== 0 || metadata === null || typeof metadata.id !== "string" || typeof metadata.status !== "string") {
    return { lookup: "error", observedAt, error: "the session record is missing required fields" };
  }
  const outcome = isRecord(metadata.last_turn_outcome) && typeof metadata.last_turn_outcome.status === "string"
    ? { status: metadata.last_turn_outcome.status, ...(typeof metadata.last_turn_outcome.reason === "string" ? { reason: metadata.last_turn_outcome.reason } : {}) }
    : null;
  return {
    lookup: "found",
    observedAt,
    alias: typeof metadata.alias === "string" && metadata.alias !== "" ? metadata.alias : undefined,
    sessionId: metadata.id,
    status: metadata.status,
    lastTurnOutcome: outcome,
    resumeAvailable: typeof metadata.resume_available === "boolean" ? metadata.resume_available : undefined,
    endedAt: typeof metadata.ended_at === "string" && metadata.ended_at !== "" ? metadata.ended_at : null,
    lastActivityAt: typeof metadata.last_activity_at === "string" ? metadata.last_activity_at : null,
    cwd: typeof metadata.cwd === "string" ? metadata.cwd : undefined
  };
}

const defaultExec: Exec = (command, args) => {
  const result = spawnSync(command, [...args], { encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", ...(result.error ? { error: result.error.message } : {}) };
};

/**
 * Read-only metadata query against the isolated session store (`sessions show`). It does not start, resume or fork anything.
 * The `--session-storage-dir` flag must come before the subcommand and must be the same directory the worker used.
 */
export class TirionCliSessionLookup implements SessionLookup {
  readonly #tirionPath: string;
  readonly #storageDir: string;
  readonly #exec: Exec;
  readonly #now: () => Date;

  constructor(options: { tirionPath: string; storageDir: string; exec?: Exec; now?: () => Date }) {
    this.#tirionPath = options.tirionPath;
    this.#storageDir = options.storageDir;
    this.#exec = options.exec ?? defaultExec;
    this.#now = options.now ?? (() => new Date());
  }

  async show(alias: string): Promise<SessionObservation> {
    const result = this.#exec(this.#tirionPath, ["--session-storage-dir", this.#storageDir, "sessions", "show", alias, "--json"]);
    return parseSessionShow(alias, result, this.#now());
  }
}
