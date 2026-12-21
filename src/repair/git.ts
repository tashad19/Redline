import { spawnSync } from "node:child_process";

/** Git on Windows rejects Node's `\\.\nul` as a config path; it accepts plain `NUL`. */
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

export class GitError extends Error {
  readonly code: "GIT_UNAVAILABLE" | "GIT_FAILED" | "GIT_TIMEOUT";
  readonly status: number | null;
  constructor(code: GitError["code"], message: string, status: number | null = null) {
    super(message);
    this.name = "GitError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Redline inspects repositories it does not trust. Git is told to read no user or system configuration, to start no filesystem
 * monitor and no hook, never to prompt, and (per command) never to run an external diff or text conversion driver.
 */
const SAFE_CONFIG: readonly string[] = [
  "-c", "core.fsmonitor=false",
  "-c", "core.untrackedCache=false",
  "-c", "core.quotepath=false",
  "-c", "core.pager=cat",
  "-c", "status.renames=false",
  "-c", "diff.renames=false",
  "-c", "diff.external=",
  "-c", "protocol.allow=never"
];

const PASS_THROUGH = ["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP", "TMPDIR"];

function safeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of Object.keys(process.env)) {
    if (PASS_THROUGH.some((allowed) => allowed.toLowerCase() === name.toLowerCase())) env[name] = process.env[name];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = NULL_DEVICE;
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_PAGER = "cat";
  env.GIT_ASKPASS = "";
  env.LC_ALL = "C";
  return env;
}

export type GitOptions = { input?: string | Buffer; timeoutMs?: number; okStatuses?: readonly number[] };

/** Runs `git <args>` in `cwd` and returns raw stdout. Throws `GitError` unless the exit status is 0 or listed in `okStatuses`. */
export function git(cwd: string, args: readonly string[], options: GitOptions = {}): Buffer {
  const result = spawnSync("git", [...SAFE_CONFIG, ...args], {
    cwd,
    env: safeEnv(),
    input: options.input,
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 512 * 1024 * 1024,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"]
  });
  if (result.error) {
    const code = (result.error as { code?: string }).code;
    if (code === "ETIMEDOUT") throw new GitError("GIT_TIMEOUT", `git ${args[0] ?? ""} timed out`);
    throw new GitError("GIT_UNAVAILABLE", `git could not run: ${result.error.message}`);
  }
  const status = result.status ?? -1;
  if (status !== 0 && !(options.okStatuses ?? []).includes(status)) {
    throw new GitError("GIT_FAILED", `git ${args.join(" ")} exited ${status}: ${String(result.stderr).trim().slice(0, 300)}`, status);
  }
  return result.stdout;
}

export const gitText = (cwd: string, args: readonly string[], options?: GitOptions): string => git(cwd, args, options).toString("utf8");

/** NUL-separated records, as produced by `-z`. */
export const splitNul = (buffer: Buffer): string[] => {
  const parts = buffer.toString("utf8").split("\0");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
};
