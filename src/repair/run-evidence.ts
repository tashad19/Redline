import { existsSync, readFileSync } from "node:fs";
import type { AuditRecord } from "./guard/audit.ts";
import { isRecord } from "./util.ts";

export type WorkerResult = {
  sessionId: string;
  outcomeStatus: string;
  outcomeReason: string | null;
  exitCode: number;
  exitClassification: string;
  toolCalls: number;
  sandboxDegraded: boolean;
  approvalBypass: boolean;
  permissionMode: string | null;
};

export type ResultAssessment =
  | { state: "missing" }
  | { state: "unreadable"; problem: string }
  | { state: "invalid"; problem: string }
  | { state: "ok"; result: WorkerResult };

/**
 * Reads `--result-file`. The schema is the one observed in Phase 0 (`schema_version 1`, `outcome.status`, `exit_code`,
 * `exit_classification`, `tools.calls`, `sandbox_degraded`, `approval_bypass`, `session_id`). A missing field is `invalid`, not
 * defaulted: a flag that cannot be read (such as `sandbox_degraded`) must never default to "fine".
 */
export function assessResultFile(path: string | null): ResultAssessment {
  if (path === null || !existsSync(path)) return { state: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { state: "unreadable", problem: (error as Error).message };
  }
  if (!isRecord(parsed)) return { state: "invalid", problem: "not a JSON object" };
  if (parsed.schema_version !== 1) return { state: "invalid", problem: `schema_version is ${String(parsed.schema_version)}, expected 1` };
  const outcome = isRecord(parsed.outcome) ? parsed.outcome : null;
  const tools = isRecord(parsed.tools) ? parsed.tools : null;
  const permissions = isRecord(parsed.permissions) ? parsed.permissions : null;
  if (
    typeof parsed.session_id !== "string" ||
    outcome === null ||
    typeof outcome.status !== "string" ||
    typeof parsed.exit_code !== "number" ||
    typeof parsed.exit_classification !== "string" ||
    tools === null ||
    typeof tools.calls !== "number" ||
    typeof parsed.sandbox_degraded !== "boolean" ||
    typeof parsed.approval_bypass !== "boolean"
  ) {
    return { state: "invalid", problem: "a required field (session_id, outcome.status, exit_code, exit_classification, tools.calls, sandbox_degraded, approval_bypass) is missing or mistyped" };
  }
  return {
    state: "ok",
    result: {
      sessionId: parsed.session_id,
      outcomeStatus: outcome.status,
      outcomeReason: typeof outcome.reason === "string" ? outcome.reason : null,
      exitCode: parsed.exit_code,
      exitClassification: parsed.exit_classification,
      toolCalls: tools.calls,
      sandboxDegraded: parsed.sandbox_degraded,
      approvalBypass: parsed.approval_bypass,
      permissionMode: permissions !== null && typeof permissions.mode === "string" ? permissions.mode : null
    }
  };
}

export type JsonlAssessment =
  | { state: "missing" }
  | { state: "unreadable"; problem: string }
  | {
      state: "ok";
      sessionId: string | null;
      /** The `run_outcome` event, which Tirion's own stream header lists as the last event of a finished run. */
      runOutcome: { status: string; reason: string | null } | null;
      lines: number;
      /** Lines that were not JSON. A torn last line is expected after a kill; anywhere else it is suspicious. */
      unparseableLines: number;
      tornTail: boolean;
    };

export function assessJsonl(path: string | null): JsonlAssessment {
  if (path === null || !existsSync(path)) return { state: "missing" };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return { state: "unreadable", problem: (error as Error).message };
  }
  const rows = text.split("\n").filter((line) => line.trim() !== "");
  let sessionId: string | null = null;
  let runOutcome: { status: string; reason: string | null } | null = null;
  let unparseable = 0;
  let tornTail = false;
  rows.forEach((row, index) => {
    let event: unknown;
    try {
      event = JSON.parse(row);
    } catch {
      unparseable += 1;
      if (index === rows.length - 1) tornTail = true;
      return;
    }
    if (!isRecord(event)) return;
    const data = isRecord(event.data) ? event.data : null;
    if (event.type === "stream_header" && data !== null && typeof data.session_id === "string") sessionId = data.session_id;
    if (event.type === "run_outcome" && data !== null && isRecord(data.outcome) && typeof data.outcome.status === "string") {
      runOutcome = { status: data.outcome.status, reason: typeof data.outcome.reason === "string" ? data.outcome.reason : null };
    }
  });
  return { state: "ok", sessionId, runOutcome, lines: rows.length, unparseableLines: unparseable, tornTail };
}

export type CompletionAssessment = {
  /** True only when the completion event, the result file and the process exit status all exist and agree. */
  complete: boolean;
  /** Meaningful only when `complete`: whether the worker reports success. */
  successful: boolean;
  sessionId: string | null;
  problems: string[];
};

export function assessCompletion(input: { exitStatus: number | null; result: ResultAssessment; jsonl: JsonlAssessment; expectedSessionId?: string | null }): CompletionAssessment {
  const problems: string[] = [];
  const { result, jsonl, exitStatus } = input;
  if (result.state !== "ok") problems.push(`result file is ${result.state}${"problem" in result ? ` (${result.problem})` : ""}`);
  if (jsonl.state !== "ok") problems.push(`JSONL stream is ${jsonl.state}`);
  else {
    if (jsonl.runOutcome === null) problems.push("the JSONL stream has no run_outcome event");
    if (jsonl.unparseableLines > (jsonl.tornTail ? 1 : 0)) problems.push(`${jsonl.unparseableLines} unparseable JSONL lines`);
  }
  if (exitStatus === null) problems.push("the process exit status was not observed");
  if (result.state === "ok" && exitStatus !== null && result.result.exitCode !== exitStatus) {
    problems.push(`exit status ${exitStatus} disagrees with the result file's exit_code ${result.result.exitCode}`);
  }
  if (result.state === "ok" && jsonl.state === "ok" && jsonl.runOutcome !== null && jsonl.runOutcome.status !== result.result.outcomeStatus) {
    problems.push(`run_outcome says "${jsonl.runOutcome.status}" but the result file says "${result.result.outcomeStatus}"`);
  }
  if (result.state === "ok" && jsonl.state === "ok" && jsonl.sessionId !== null && jsonl.sessionId !== result.result.sessionId) {
    problems.push("the JSONL stream and the result file name different sessions");
  }
  if (result.state === "ok" && input.expectedSessionId && input.expectedSessionId !== result.result.sessionId) {
    problems.push(`the result file is for session ${result.result.sessionId}, not the recorded ${input.expectedSessionId}`);
  }
  const complete = problems.length === 0;
  const successful =
    complete && result.state === "ok" && exitStatus === 0 && result.result.exitClassification === "success" && result.result.outcomeStatus === "completed";
  return { complete, successful, sessionId: result.state === "ok" ? result.result.sessionId : jsonl.state === "ok" ? jsonl.sessionId : null, problems };
}

export type GuardAuditAssessment = {
  /** True only when the guard demonstrably ran for the whole session and covered every call the worker made. */
  guarded: boolean;
  heartbeat: boolean;
  preToolUse: number;
  allowed: number;
  denied: number;
  distinctCalls: number;
  expectedCalls: number | null;
  problems: string[];
};

/**
 * Compares the guard's audit with what the worker reports having done. The invariants (Phase 0 showed hooks can be silently
 * disabled): a SessionStart heartbeat exists; every record carries this repair's nonce; every call that actually executed had an
 * `allow` decision first; the audit covers at least as many distinct calls as the result's `tools.calls`; no line is torn.
 */
export function assessGuardAudit(input: { path: string | null; nonce: string | null; expectedToolCalls: number | null }): GuardAuditAssessment {
  const base: GuardAuditAssessment = { guarded: false, heartbeat: false, preToolUse: 0, allowed: 0, denied: 0, distinctCalls: 0, expectedCalls: input.expectedToolCalls, problems: [] };
  if (input.path === null || input.nonce === null) return { ...base, problems: ["no audit path or nonce is recorded"] };
  if (!existsSync(input.path)) return { ...base, problems: ["the guard wrote no audit file: it never ran"] };
  let text: string;
  try {
    text = readFileSync(input.path, "utf8");
  } catch (error) {
    return { ...base, problems: [`the audit is unreadable: ${(error as Error).message}`] };
  }
  const problems: string[] = [];
  const records: AuditRecord[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const record = JSON.parse(line) as AuditRecord;
      if (!isRecord(record) || record.v !== 1 || typeof record.event !== "string") throw new Error("shape");
      records.push(record);
    } catch {
      problems.push("the audit has an unparseable line");
    }
  }
  if (records.some((record) => record.nonce !== input.nonce)) problems.push("the audit has records for another repair or run");
  const mine = records.filter((record) => record.nonce === input.nonce);
  const heartbeat = mine.some((record) => record.event === "SessionStart");
  if (!heartbeat) problems.push("no SessionStart heartbeat: the guard was not active from the start of the session");
  if (mine.some((record) => record.event === "GuardError")) problems.push("the guard reported an internal error");
  const pre = mine.filter((record) => record.event === "PreToolUse");
  const allowedIds = new Set(pre.filter((record) => record.decision === "allow" && record.call_id !== undefined).map((record) => record.call_id as string));
  const deniedIds = new Set(pre.filter((record) => record.decision === "deny" && record.call_id !== undefined).map((record) => record.call_id as string));
  const post = mine.filter((record) => record.event === "PostToolUse" || record.event === "PostToolUseFailure");
  for (const record of post) {
    if (record.executed === true && !(record.call_id !== undefined && allowedIds.has(record.call_id))) {
      problems.push(`call ${record.call_id ?? "?"} (${record.tool ?? "?"}) executed without an audited allow decision`);
    }
  }
  const distinct = new Set([...pre, ...post].map((record) => record.call_id).filter((id): id is string => id !== undefined));
  if (input.expectedToolCalls === null) problems.push("the result's tool-call count is unknown, so audit coverage cannot be checked");
  else if (distinct.size < input.expectedToolCalls) problems.push(`the audit covers ${distinct.size} calls but the worker made ${input.expectedToolCalls}`);
  return {
    guarded: problems.length === 0,
    heartbeat,
    preToolUse: pre.length,
    allowed: allowedIds.size,
    denied: deniedIds.size,
    distinctCalls: distinct.size,
    expectedCalls: input.expectedToolCalls,
    problems
  };
}
