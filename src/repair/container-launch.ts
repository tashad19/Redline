import { join } from "node:path";
import { assertAbsolute } from "./paths.ts";
import { WORKER_MODEL, WORKER_PROVIDER } from "./settings.ts";
import type { WorkerLayout } from "./sandbox.ts";
import { canonicalJson, compareCodeUnits, sha256Hex } from "./util.ts";

/**
 * The launch specification for a Tirion worker that runs INSIDE the Windows AppContainer, talking to the supervisor's gateway.
 * It is a separate specification from `launch.ts` on purpose: there the OS sandbox is Tirion's own (`--shell-sandbox required`)
 * and the work order arrives on stdin; here the confinement is supplied by the caller (`external`), the session must never be
 * handed to a Tirion background service (`--in-process`), and the work order is an argument because the container has no stdin.
 *
 * Building a specification starts nothing and authorizes nothing.
 */
export class ContainerLaunchError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`the container worker launch is not safe: ${problems.join("; ")}`);
    this.name = "ContainerLaunchError";
    this.problems = problems;
  }
}

export type ContainerLaunchInput = {
  layout: WorkerLayout;
  /** Absolute path of the Tirion executable as the CONTAINER sees it (a copy in the read-only runtime directory). */
  tirionExe: string;
  /** Redline's generated settings, in the read-only runtime directory so the worker cannot rewrite them. */
  settingsFile: string;
  /** The gateway CA certificate (public part only), in the runtime directory. */
  caBundle: string;
  sessionAlias: string;
  workOrder: string;
  deadlineSeconds: number;
  maxModelRequests: number;
};

export type ContainerLaunchSpec = {
  exe: string;
  args: string[];
  env: Record<string, string>;
  resultFile: string;
  sessionsDir: string;
  tirionHome: string;
  digest: string;
};

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Windows limits a command line to 32767 characters; leave room for the fixed arguments. */
export const MAX_INLINE_WORK_ORDER = 16 * 1024;

export function containerTirionEnv(layout: WorkerLayout, input: { settingsFile: string; caBundle: string; tirionHome?: string }): Record<string, string> {
  return {
    TIRION_HOME: input.tirionHome ?? join(layout.homeDir, "tirion"),
    TIRION_SETTINGS_PATH: input.settingsFile,
    TIRION_CA_BUNDLE: input.caBundle,
    TIRION_DISABLE_TELEMETRY: "1",
    TIRION_CONTEXT_AGENTS_MD_BUDGET_BYTES: "0",
    TIRION_SERVICE_IN_PROCESS: "1"
  };
}

export function buildContainerWorkerLaunch(input: ContainerLaunchInput): ContainerLaunchSpec {
  const problems: string[] = [];
  if (!ALIAS.test(input.sessionAlias) || input.sessionAlias.toLowerCase().startsWith("sess_")) problems.push("the session alias is not a valid caller-assigned Tirion session id");
  if (!Number.isInteger(input.deadlineSeconds) || input.deadlineSeconds < 30 || input.deadlineSeconds > 3600) problems.push("deadlineSeconds must be 30-3600");
  if (!Number.isInteger(input.maxModelRequests) || input.maxModelRequests < 1 || input.maxModelRequests > 500) problems.push("maxModelRequests must be 1-500");
  if (input.workOrder.length === 0 || input.workOrder.length > MAX_INLINE_WORK_ORDER || /[\0]/.test(input.workOrder)) problems.push(`the work order must be 1 character to ${MAX_INLINE_WORK_ORDER} characters of text`);
  try {
    for (const [label, path] of [["tirion executable", input.tirionExe], ["settings file", input.settingsFile], ["CA bundle", input.caBundle]] as const) assertAbsolute(label, path);
  } catch (error) {
    problems.push((error as Error).message);
  }
  if (problems.length > 0) throw new ContainerLaunchError(problems);

  const resultFile = join(input.layout.homeDir, "out", "result.json");
  const sessionsDir = join(input.layout.homeDir, "sessions");
  const spec: ContainerLaunchSpec = {
    exe: input.tirionExe,
    args: [
      "-C", input.layout.scratchDir,
      "--mode", "build",
      "--build-provider-profile", WORKER_PROVIDER,
      "--build-base-model", WORKER_MODEL,
      "--access", "manual",
      "--shell-sandbox", "external",
      "--prompt-permission-mode", "fail-on-ask",
      "--no-subagents",
      "--no-memory-auto-save",
      "--in-process",
      "--format", "jsonl",
      "--result-file", resultFile,
      "--session-storage-dir", sessionsDir,
      "--session-id", input.sessionAlias,
      "--timeout", String(input.deadlineSeconds),
      "--max-model-requests", String(input.maxModelRequests),
      "--prompt", input.workOrder
    ],
    env: containerTirionEnv(input.layout, input),
    resultFile,
    sessionsDir,
    tirionHome: join(input.layout.homeDir, "tirion"),
    digest: ""
  };
  const after = verifyContainerLaunchSpec(spec, input.layout);
  if (after.length > 0) throw new ContainerLaunchError(after);
  return { ...spec, digest: sha256Hex(canonicalJson({ exe: spec.exe, args: spec.args, envKeys: Object.keys(spec.env).sort(compareCodeUnits), workOrderSha256: sha256Hex(input.workOrder) })) };
}

const FORBIDDEN_FLAGS = ["--resume", "--resume-existing", "--continue", "--allow-network", "--ephemeral", "--access-profile", "--config-set", "--instructions-file", "--mcp-config", "--chat", "--hooks-config", "--output-schema"];
const CREDENTIAL_NAME = /(TOKEN|SECRET|PASSWORD|API_?KEY|CREDENTIAL|^GH_|^GITHUB|^SONAR|^OPENAI|^ANTHROPIC)/i;

/** An independent check of a container launch spec, run immediately before any spawn. Empty means it satisfies every container launch rule. */
export function verifyContainerLaunchSpec(spec: ContainerLaunchSpec, layout: WorkerLayout): string[] {
  const problems: string[] = [];
  const count = (flag: string): number => spec.args.filter((arg) => arg === flag).length;
  const has = (flag: string, value?: string): boolean => {
    const index = spec.args.indexOf(flag);
    return index >= 0 && (value === undefined || spec.args[index + 1] === value);
  };
  for (const [flag, expected] of [["--build-provider-profile", WORKER_PROVIDER], ["--build-base-model", WORKER_MODEL]] as const) {
    if (count(flag) !== 1 || !has(flag, expected) || spec.args.some((arg) => arg.startsWith(`${flag}=`))) problems.push(`${flag} must appear exactly once with value ${expected}`);
  }
  if (!has("--shell-sandbox", "external")) problems.push("--shell-sandbox external is required: the AppContainer is the confinement");
  if (!has("--in-process")) problems.push("--in-process is mandatory: a session hosted by a Tirion service would run outside the container with the user's credential");
  if (!has("--prompt-permission-mode", "fail-on-ask")) problems.push("--prompt-permission-mode fail-on-ask is mandatory");
  if (!has("--access", "manual")) problems.push("--access manual is mandatory");
  if (!has("--no-subagents") || !has("--no-memory-auto-save")) problems.push("--no-subagents and --no-memory-auto-save are mandatory");
  if (!has("--format", "jsonl") || !has("--result-file") || !has("--session-storage-dir") || !has("--session-id")) problems.push("jsonl output, a result file, an isolated session store and a session id are all required");
  if (!has("--timeout") || !has("--max-model-requests")) problems.push("--timeout and --max-model-requests are required");
  if (count("--prompt") !== 1) problems.push("exactly one --prompt is required");
  if (!has("-C", layout.scratchDir)) problems.push("the worker must run in its scratch copy");
  for (const flag of FORBIDDEN_FLAGS) if (spec.args.includes(flag)) problems.push(`${flag} must never be passed to a worker`);
  if (spec.args.some((arg) => /auto-approve|allow-and-record/.test(arg))) problems.push("only fail-on-ask is acceptable");
  for (const flag of ["--result-file", "--session-storage-dir"]) {
    const path = spec.args[spec.args.indexOf(flag) + 1] ?? "";
    if (!path.toLowerCase().startsWith(layout.homeDir.toLowerCase())) problems.push(`${flag} must live in the worker's home, not elsewhere`);
  }
  for (const key of Object.keys(spec.env)) if (CREDENTIAL_NAME.test(key)) problems.push(`environment variable ${key} looks like a credential`);
  const allowed = new Set(["tirion_home", "tirion_settings_path", "tirion_ca_bundle", "tirion_disable_telemetry", "tirion_context_agents_md_budget_bytes", "tirion_service_in_process"]);
  for (const key of Object.keys(spec.env)) if (!allowed.has(key.toLowerCase())) problems.push(`environment variable ${key} is not on the container allowlist`);
  if (spec.env.TIRION_DISABLE_TELEMETRY !== "1") problems.push("telemetry must be disabled");
  if (spec.env.TIRION_HOME === undefined || !spec.env.TIRION_HOME.toLowerCase().startsWith(layout.homeDir.toLowerCase())) problems.push("TIRION_HOME must be inside the worker's home, never the user's Tirion home");
  if (spec.env.TIRION_CA_BUNDLE === undefined || spec.env.TIRION_SETTINGS_PATH === undefined) problems.push("the gateway CA bundle and Redline's settings file must be set");
  return problems;
}
