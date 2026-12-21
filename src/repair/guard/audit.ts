import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";

/** One line of the guard's audit file. Every record carries the repair's nonce so that a stale or foreign file is recognisable. */
export type AuditRecord = {
  v: 1;
  ts: string;
  nonce: string;
  pid: number;
  event: "SessionStart" | "PreToolUse" | "PostToolUse" | "PostToolUseFailure" | "GuardError";
  call_id?: string;
  tool?: string;
  decision?: "allow" | "deny";
  reason?: string;
  executed?: boolean;
  status?: string;
  session_id?: string;
  /** What the call touched, summarised: a repository-relative path or the exact shell command. */
  subject?: string;
};

/**
 * Appends one record and forces it to disk. It throws on any failure, and the guard treats that as a refusal: a call that cannot
 * be audited is not allowed, because an unaudited run is indistinguishable from an unguarded one.
 */
export function appendAudit(path: string, record: AuditRecord): void {
  const fd = openSync(path, "a");
  try {
    writeSync(fd, `${JSON.stringify(record)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
