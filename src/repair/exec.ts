import { closeSync, openSync, readSync, statSync } from "node:fs";
import { existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { CREDENTIAL_NAME, WORKER_ENV_ALLOWLIST } from "./launch.ts";

export type ProcessOutcome = {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  error: string | null;
  durationMs: number;
  startedAt: string;
};

/** Ends a process and every descendant. On Windows `taskkill /T` is the only dependable way to stop a `.cmd` or npm chain. */
export function killProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") {
      const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
      spawnSync(join(root, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 15_000 });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // The process may already have exited.
  }
}

/**
 * Runs one program to completion with an exact environment (nothing is inherited), an optional stdin, a hard deadline and
 * output sent straight to files, so a chatty process cannot exhaust memory. Never throws: a failure to start is an outcome.
 */
export function runProcess(input: {
  file: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
  stdoutPath: string;
  stderrPath?: string;
}): Promise<ProcessOutcome> {
  const startedAt = new Date();
  return new Promise((resolve) => {
    let outFd: number | undefined;
    let errFd: number | undefined;
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (outcome: Omit<ProcessOutcome, "durationMs" | "startedAt" | "timedOut">): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      for (const fd of new Set([outFd, errFd])) if (fd !== undefined) closeSync(fd);
      resolve({ ...outcome, timedOut, durationMs: Date.now() - startedAt.getTime(), startedAt: startedAt.toISOString() });
    };
    try {
      outFd = openSync(input.stdoutPath, "w");
      errFd = input.stderrPath === undefined || input.stderrPath === input.stdoutPath ? outFd : openSync(input.stderrPath, "w");
      const child = spawn(input.file, [...input.args], {
        cwd: input.cwd,
        env: input.env,
        stdio: [input.stdin === undefined ? "ignore" : "pipe", outFd, errFd],
        windowsHide: true,
        detached: false,
        shell: false
      });
      if (input.stdin !== undefined && child.stdin !== null) {
        child.stdin.on("error", () => undefined);
        child.stdin.end(input.stdin);
      }
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid);
        // If the tree will not die, still report instead of hanging forever.
        setTimeout(() => finish({ exitCode: null, signal: null, error: "the process did not exit after being killed" }), 15_000).unref();
      }, input.timeoutMs);
      child.on("error", (error) => finish({ exitCode: null, signal: null, error: error.message }));
      child.on("close", (code, signal) => finish({ exitCode: code, signal, error: null }));
    } catch (error) {
      finish({ exitCode: null, signal: null, error: (error as Error).message });
    }
  });
}

/** The last `maxBytes` of a file as text, and whether anything earlier was dropped. */
export function readTail(path: string, maxBytes = 64 * 1024): { text: string; truncated: boolean } {
  if (!existsSync(path)) return { text: "", truncated: false };
  const size = statSync(path).size;
  const length = Math.min(size, maxBytes);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buffer, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  return { text: buffer.toString("utf8"), truncated: size > maxBytes };
}

/** How to run `npm <args>` without a shell: through the npm CLI script that ships beside node, else a plain `npm`. */
export function npmInvocation(args: readonly string[]): { file: string; args: string[] } {
  const cli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(cli)) return { file: process.execPath, args: [cli, ...args] };
  return { file: "npm", args: [...args] };
}

/**
 * The environment of a test, typecheck or lint run: the worker allowlist plus the few non-secret variables npm needs, and
 * never anything that looks like a credential. GitHub, Sonar and model keys of the parent process do not pass through.
 */
export function checkEnvironment(parentEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...WORKER_ENV_ALLOWLIST, "APPDATA", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"]) {
    const key = Object.keys(parentEnv).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    const value = key === undefined ? undefined : parentEnv[key];
    if (key !== undefined && value !== undefined && value !== "" && !CREDENTIAL_NAME.test(key)) env[key] = value;
  }
  env.CI = "1";
  env.NO_COLOR = "1";
  env.FORCE_COLOR = "0";
  env.npm_config_update_notifier = "false";
  env.npm_config_fund = "false";
  env.npm_config_audit = "false";
  return env;
}
