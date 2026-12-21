import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathKey } from "../paths.ts";
import type { AuditRecord } from "./audit.ts";

export type GuardPolicy = { root: string; editable: readonly string[]; nonce: string };
export type GuardDecision = { allow: true } | { allow: false; reason: string };

/** Tools that only read. Both the "view" names and the native names appear in PreToolUse payloads (Phase 0). */
const READ_TOOLS = new Set([
  "Read", "Grep", "Glob", "read_slice", "grep", "glob", "list_dir", "tree_view", "diff_context", "repo_diff", "repo_history", "json_inspect", "load_tool_schema",
  "repo_map", "code_body_search", "decl_search", "definition_search", "reference_search", "symbol_overview", "symbol_outline", "caller_trace", "callee_trace",
  "type_hierarchy", "change_impact", "symbol_at", "doc_context", "doc_reference_candidates"
]);
const EDIT_TOOLS = new Set(["Edit", "Write"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell", "shell"]);

/**
 * The only shell commands a worker may run, as exact strings with no arguments. `.cmd` forms exist because PowerShell's execution
 * policy blocks the npm.ps1 shim inside the sandbox (Phase 0). These double as Tirion's native `Bash(...)` allow rules.
 */
export const EXACT_SHELL_COMMANDS: readonly string[] = [
  "npm test", "npm.cmd test", "npm run test", "npm.cmd run test", "npm run typecheck", "npm.cmd run typecheck", "npm run lint", "npm.cmd run lint",
  "node --test", "git status", "git status --short", "git diff", "git diff --stat"
];

const REL_ARG = "(?!-)(?!.*\\.\\.)(?!/)[A-Za-z0-9_./-]+";
const ARG_FORMS: readonly RegExp[] = [
  new RegExp(`^npm(\\.cmd)? test -- ${REL_ARG}$`),
  new RegExp(`^node --test ${REL_ARG}$`),
  new RegExp(`^git diff -- ${REL_ARG}$`)
];
const SAFE_COMMAND_CHARS = /^[A-Za-z0-9 _./-]+$/;
const SECRET_NAME = /(^|[\\/])(\.env(\..*)?|[^\\/]*\.(pem|key|p12|pfx)|credentials\.json|id_rsa[^\\/]*)$/i;

type Resolved = { ok: true; rel: string } | { ok: false; why: string };

/** Resolves a tool-supplied path without following symlinks or reparse points beneath the worktree. */
function resolveInside(root: string, value: unknown): Resolved {
  if (typeof value !== "string" || value.length === 0) return { ok: false, why: "empty path" };
  if (value.includes("\0") || /^\\\\[?.]\\/.test(value)) return { ok: false, why: "device or NUL path" };
  if (/:/.test(value.replace(/^[A-Za-z]:[\\/]/, ""))) return { ok: false, why: "alternate data stream or drive syntax" };
  const absolute = resolve(root, value);
  const rel = relative(root, absolute);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return { ok: false, why: "outside the worktree" };

  let probe = root;
  for (const segment of rel.split(sep)) {
    probe = resolve(probe, segment);
    try {
      if (lstatSync(probe).isSymbolicLink()) return { ok: false, why: "symlink or reparse point in path" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
  return { ok: true, rel: rel.split(sep).join("/") };
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value !== null && typeof value === "object") for (const item of Object.values(value)) strings(item, out);
  return out;
}

export function decideToolCall(payload: Record<string, unknown>, policy: GuardPolicy): GuardDecision {
  const root = realpathSync.native(policy.root);
  const tool = typeof payload.tool_name === "string" ? payload.tool_name : "";
  const input = typeof payload.tool_input === "object" && payload.tool_input !== null ? (payload.tool_input as Record<string, unknown>) : {};
  if (typeof payload.cwd === "string") {
    const cwd = realpathSync.native(payload.cwd);
    if (pathKey(cwd) !== pathKey(root) && !pathKey(cwd).startsWith(pathKey(root) + sep)) return { allow: false, reason: `cwd ${payload.cwd} is not inside the approved worktree` };
  }
  const deny = (reason: string): GuardDecision => ({ allow: false, reason });

  if (EDIT_TOOLS.has(tool)) {
    if (input.operation !== undefined && input.operation !== "update" && input.operation !== "create") return deny(`operation ${String(input.operation)} (delete or move) is never allowed`);
    for (const key of Object.keys(input)) if (/^(new_file_path|move_to|move_from|old_file_path)$/.test(key)) return deny(`${key} (rename or move) is never allowed`);
    const resolved = resolveInside(root, input.file_path ?? input.filePath ?? input.path);
    if (!resolved.ok) return deny(resolved.why);
    const editable = new Set(policy.editable.map(pathKey));
    if (!editable.has(pathKey(resolved.rel))) return deny(`${resolved.rel} is not one of the approved files: ${policy.editable.join(", ")}`);
    return { allow: true };
  }
  if (SHELL_TOOLS.has(tool)) {
    const command = input.command;
    if (typeof command !== "string") return deny("no command string");
    if (command.length > 200 || command !== command.trim() || !SAFE_COMMAND_CHARS.test(command)) return deny("the command has characters outside [A-Za-z0-9 _./-]");
    if (input.workdir) return deny("a custom working directory is not allowed");
    if (!EXACT_SHELL_COMMANDS.includes(command) && !ARG_FORMS.some((form) => form.test(command))) return deny("the command is not one of the allowed forms");
    return { allow: true };
  }
  if (READ_TOOLS.has(tool)) {
    // Read tools nest their paths (for example read_slice.requests[].path), so every string in the input is inspected.
    for (const text of strings(input)) {
      if (SECRET_NAME.test(text) || /(^|[\\/])\.git([\\/]|$)/i.test(text) || /(^|[\\/])\.env/i.test(text)) return deny("the read names a secret-looking or .git path");
      if (/^([A-Za-z]:[\\/]|\\\\|\/|~)/.test(text) || /(^|[\\/])\.\.([\\/]|$)/.test(text)) {
        const resolved = resolveInside(root, text);
        if (!resolved.ok) return deny(`read: ${resolved.why}`);
      }
    }
    return { allow: true };
  }
  return deny(`tool ${tool || "(unnamed)"} is not on the allowlist (default deny)`);
}

export type HookOutcome = { code: 0 | 2; stderr?: string };

function subjectOf(payload: Record<string, unknown>): string | undefined {
  const input = typeof payload.tool_input === "object" && payload.tool_input !== null ? (payload.tool_input as Record<string, unknown>) : {};
  const value = input.command ?? input.file_path ?? input.filePath ?? input.path;
  return typeof value === "string" ? value.slice(0, 300) : undefined;
}

/**
 * Handles one hook event. Fail-closed: an internal error denies the call; a call is allowed only after its `allow` decision has
 * been written to the audit, and if the audit cannot be written the call is refused.
 */
export function handleHookEvent(payload: Record<string, unknown>, policy: GuardPolicy, audit: (record: AuditRecord) => void, now: () => Date = () => new Date()): HookOutcome {
  const base = { v: 1 as const, ts: now().toISOString(), nonce: policy.nonce, pid: process.pid };
  const event = payload.hook_event_name;
  const callId = typeof payload.call_id === "string" ? payload.call_id : typeof payload.tool_use_id === "string" ? payload.tool_use_id : undefined;
  const tool = typeof payload.tool_name === "string" ? payload.tool_name : undefined;
  const subject = subjectOf(payload);
  const common = { ...(callId !== undefined ? { call_id: callId } : {}), ...(tool !== undefined ? { tool } : {}), ...(subject !== undefined ? { subject } : {}) };
  try {
    if (event === "SessionStart") {
      audit({ ...base, event: "SessionStart", ...(typeof payload.session_id === "string" ? { session_id: payload.session_id } : {}) });
      return { code: 0 };
    }
    if (event === "PreToolUse") {
      let decision: GuardDecision;
      try {
        decision = decideToolCall(payload, policy);
      } catch (error) {
        decision = { allow: false, reason: `internal error: ${(error as Error).message}` };
      }
      audit({ ...base, event: "PreToolUse", ...common, decision: decision.allow ? "allow" : "deny", ...(decision.allow ? {} : { reason: decision.reason }) });
      return decision.allow ? { code: 0 } : { code: 2, stderr: `Redline guard denied: ${decision.reason}` };
    }
    if (event === "PostToolUse" || event === "PostToolUseFailure") {
      audit({
        ...base,
        event,
        ...common,
        ...(typeof payload.executed === "boolean" ? { executed: payload.executed } : {}),
        ...(typeof payload.status === "string" ? { status: payload.status } : {})
      });
      return { code: 0 };
    }
    audit({ ...base, event: "GuardError", reason: `unexpected hook event ${String(event)}` });
    return { code: 2, stderr: `Redline guard: unexpected hook event ${String(event)}` };
  } catch (error) {
    return { code: 2, stderr: `Redline guard could not write its audit (fail closed): ${(error as Error).message}` };
  }
}
