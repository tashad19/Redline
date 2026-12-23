import { sha256Hex, canonicalJson, compareCodeUnits } from "./util.ts";
import { assertAbsolute, assertOutside } from "./paths.ts";
import { WORKER_MODEL, WORKER_PROVIDER } from "./settings.ts";
import type { WorkerResult } from "./run-evidence.ts";

export class LaunchError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`the worker launch is not safe: ${problems.join("; ")}`);
    this.name = "LaunchError";
    this.problems = problems;
  }
}

/**
 * The only variables a worker inherits. Phase 0 showed that both the shell commands and the hooks inherit the launcher's
 * environment, and that without LOCALAPPDATA and USERPROFILE the Windows sandbox degrades. Nothing else is passed through.
 */
export const WORKER_ENV_ALLOWLIST: readonly string[] =
  process.platform === "win32" ? ["PATH", "SystemRoot", "windir", "TEMP", "TMP", "ComSpec", "PATHEXT", "LOCALAPPDATA", "USERPROFILE"] : ["PATH", "HOME", "TMPDIR"];

export const CREDENTIAL_NAME = /(TOKEN|SECRET|PASSWORD|API_?KEY|CREDENTIAL|^GH_|^GITHUB|^SONAR|^OPENAI|^ANTHROPIC|^OLLAMA|^AWS_|^AZURE_|^GOOGLE_)/i;

/** The worker's environment: the allowlisted names from the parent, plus the settings and privacy variables Redline sets itself. */
export function buildWorkerEnv(parentEnv: NodeJS.ProcessEnv, settingsPath: string): Record<string, string> {
  const problems: string[] = [];
  const env: Record<string, string> = {};
  for (const name of WORKER_ENV_ALLOWLIST) {
    const key = Object.keys(parentEnv).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    const value = key === undefined ? undefined : parentEnv[key];
    if (key === undefined || value === undefined || value === "") problems.push(`${name} is not set in the parent environment (the shell sandbox would degrade)`);
    else env[key] = value;
  }
  env.TIRION_SETTINGS_PATH = settingsPath;
  env.TIRION_DISABLE_TELEMETRY = "1";
  env.TIRION_CONTEXT_AGENTS_MD_BUDGET_BYTES = "0";
  for (const key of Object.keys(env)) if (CREDENTIAL_NAME.test(key)) problems.push(`${key} looks like a credential and must not reach the worker`);
  if (problems.length > 0) throw new LaunchError(problems);
  return env;
}

export type LaunchInput = {
  tirionPath: string;
  worktree: string;
  sessionAlias: string;
  storageDir: string;
  resultFile: string;
  jsonlFile: string;
  stderrFile: string;
  settingsFile: string;
  hooksFile: string;
  deadlineSeconds: number;
  maxModelRequests: number;
  workOrder: string;
  parentEnv: NodeJS.ProcessEnv;
};

export type LaunchSpec = {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** The work order goes on stdin (`--prompt -`): Phase 0 showed a model refuses instructions that arrive as an attached file. */
  stdin: string;
  stdoutFile: string;
  stderrFile: string;
  options: { detached: false; windowsHide: true; cwd: string };
  /** Digest of everything that defines the launch, for the ledger. */
  digest: string;
};

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Builds, but never starts or authorizes, a worker command. Structural validation is not evidence isolation or permission to launch. */
export function buildWorkerLaunch(input: LaunchInput): LaunchSpec {
  const problems: string[] = [];
  if (!ALIAS.test(input.sessionAlias) || input.sessionAlias.toLowerCase().startsWith("sess_")) problems.push("the session alias is not a valid caller-assigned Tirion session id");
  if (!Number.isInteger(input.deadlineSeconds) || input.deadlineSeconds < 30 || input.deadlineSeconds > 3600) problems.push("deadlineSeconds must be 30-3600");
  if (!Number.isInteger(input.maxModelRequests) || input.maxModelRequests < 1 || input.maxModelRequests > 500) problems.push("maxModelRequests must be 1-500");
  if (input.workOrder.length === 0 || input.workOrder.length > 64 * 1024 || input.workOrder.includes("\0")) problems.push("the work order must be 1 byte to 64 KiB of text");
  try {
    assertAbsolute("tirion path", input.tirionPath);
    assertAbsolute("worktree", input.worktree);
    for (const [label, path] of [["session storage", input.storageDir], ["result file", input.resultFile], ["JSONL file", input.jsonlFile], ["stderr file", input.stderrFile], ["settings file", input.settingsFile], ["hooks file", input.hooksFile]] as const) {
      assertOutside(label, path, input.worktree);
    }
  } catch (error) {
    problems.push((error as Error).message);
  }
  if (problems.length > 0) throw new LaunchError(problems);
  const env = buildWorkerEnv(input.parentEnv, input.settingsFile);
  const args = [
    "-C", input.worktree,
    "--mode", "build",
    "--build-provider-profile", WORKER_PROVIDER,
    "--build-base-model", WORKER_MODEL,
    "--access", "manual",
    "--shell-sandbox", "required",
    "--prompt-permission-mode", "fail-on-ask",
    "--no-subagents",
    "--no-memory-auto-save",
    "--format", "jsonl",
    "--result-file", input.resultFile,
    "--session-storage-dir", input.storageDir,
    "--session-id", input.sessionAlias,
    "--hooks-config", `@${input.hooksFile}`,
    "--timeout", String(input.deadlineSeconds),
    "--max-model-requests", String(input.maxModelRequests),
    "--prompt", "-"
  ];
  const spec: LaunchSpec = {
    command: input.tirionPath,
    args,
    env,
    stdin: input.workOrder,
    stdoutFile: input.jsonlFile,
    stderrFile: input.stderrFile,
    options: { detached: false, windowsHide: true, cwd: input.worktree },
    digest: ""
  };
  const problemsAfter = verifyLaunchSpec(spec);
  if (problemsAfter.length > 0) throw new LaunchError(problemsAfter);
  return { ...spec, digest: sha256Hex(canonicalJson({ command: spec.command, args: spec.args, envKeys: Object.keys(env).sort(compareCodeUnits), stdinSha256: sha256Hex(spec.stdin) })) };
}

const FORBIDDEN_FLAGS = ["--resume", "--resume-existing", "--continue", "--allow-network", "--ephemeral", "--access-profile", "--config-set", "--instructions-file", "--mcp-config", "--chat", "--in-process"];

/** An independent check of a launch spec, run immediately before any spawn. Empty means it satisfies every Phase 1 launch rule. */
export function verifyLaunchSpec(spec: LaunchSpec): string[] {
  const problems: string[] = [];
  const has = (flag: string, value?: string): boolean => {
    const index = spec.args.indexOf(flag);
    return index >= 0 && (value === undefined || spec.args[index + 1] === value);
  };
  if (!has("--shell-sandbox", "required")) problems.push("--shell-sandbox required is mandatory");
  for (const [flag, expected] of [["--build-provider-profile", WORKER_PROVIDER], ["--build-base-model", WORKER_MODEL]] as const) {
    if (spec.args.filter((arg) => arg === flag).length !== 1 || !has(flag, expected) || spec.args.some((arg) => arg.startsWith(`${flag}=`))) {
      problems.push(`${flag} must appear exactly once with value ${expected}`);
    }
  }
  if (!has("--prompt-permission-mode", "fail-on-ask")) problems.push("--prompt-permission-mode fail-on-ask is mandatory");
  if (!has("--access", "manual")) problems.push("--access manual is mandatory");
  if (!has("--no-subagents")) problems.push("--no-subagents is mandatory");
  if (!has("--no-memory-auto-save")) problems.push("--no-memory-auto-save is mandatory");
  if (!has("--format", "jsonl") || !has("--result-file")) problems.push("--format jsonl and --result-file are both required for completion checks");
  if (!has("--session-storage-dir") || !has("--session-id")) problems.push("an isolated session store and a caller-assigned session id are required");
  if (!spec.args.some((arg, index) => arg === "--hooks-config" && (spec.args[index + 1] ?? "").startsWith("@"))) problems.push("the guard hooks config is required");
  if (!has("--timeout") || !has("--max-model-requests")) problems.push("--timeout and --max-model-requests are required");
  if (!has("--prompt", "-")) problems.push("the work order must be read from stdin (--prompt -)");
  for (const flag of FORBIDDEN_FLAGS) if (spec.args.includes(flag)) problems.push(`${flag} must never be passed to a worker`);
  if (spec.args.some((arg) => /auto-approve|allow-and-record/.test(arg))) problems.push("only fail-on-ask is acceptable");
  if (spec.options.detached !== false) problems.push("the worker must not be detached (a detached orphan keeps working after Redline dies)");
  for (const key of Object.keys(spec.env)) if (CREDENTIAL_NAME.test(key)) problems.push(`environment variable ${key} looks like a credential`);
  if (spec.env.TIRION_SETTINGS_PATH === undefined) problems.push("TIRION_SETTINGS_PATH must name Redline's own settings file");
  if (spec.env.TIRION_DISABLE_TELEMETRY !== "1") problems.push("telemetry must be disabled for the launch");
  const allowed = new Set([...WORKER_ENV_ALLOWLIST.map((name) => name.toLowerCase()), "tirion_settings_path", "tirion_disable_telemetry", "tirion_context_agents_md_budget_bytes"]);
  for (const key of Object.keys(spec.env)) if (!allowed.has(key.toLowerCase())) problems.push(`environment variable ${key} is not on the allowlist`);
  return problems;
}

/** Why a *complete* worker result must still be rejected. Empty means acceptable so far. */
export function resultRejections(result: WorkerResult): string[] {
  const reasons: string[] = [...result.modelEvidenceProblems];
  if (result.sandboxDegraded) reasons.push("sandbox_degraded is true: commands ran without OS confinement");
  if (result.approvalBypass) reasons.push("approval_bypass is true: permission requests were auto-approved");
  if (result.permissionMode !== null && result.permissionMode !== "fail-on-ask") reasons.push(`permission mode was ${result.permissionMode}, not fail-on-ask`);
  return reasons;
}
