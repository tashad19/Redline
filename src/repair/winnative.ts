import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord, sha256Hex } from "./util.ts";

/**
 * Windows-only trusted-side primitives (handle-based file operations, AppContainer launch with a Job Object, ACLs). They live in
 * native/RedlineWin.cs, compiled on demand by the .NET Framework compiler that ships with Windows. Nothing here is a security
 * boundary by itself: the callers decide what to trust, and the boundary is the operating system object the helper creates.
 */
export class NativeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "NativeError";
    this.code = code;
  }
}

export const NATIVE_SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "native", "RedlineWin.cs");
const CSC = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

export type NativeHelper = { exe: string; sourceSha256: string; exeSha256: string };

/** Compiles the helper next to its source (the file name carries the source hash, so a stale binary is never reused). */
export function ensureNativeHelper(outDir: string = resolve(dirname(NATIVE_SOURCE), "bin")): NativeHelper {
  if (process.platform !== "win32") throw new NativeError("unsupported_platform", "the Windows helper only runs on Windows");
  if (!existsSync(CSC)) throw new NativeError("compiler_missing", `${CSC} was not found`);
  const sourceSha256 = sha256Hex(readFileSync(NATIVE_SOURCE));
  const exe = join(outDir, `RedlineWin-${sourceSha256.slice(0, 16)}.exe`);
  if (!existsSync(exe)) {
    mkdirSync(outDir, { recursive: true });
    const temp = `${exe}.${process.pid}.tmp`;
    const built = spawnSync(CSC, ["/nologo", "/optimize+", "/platform:x64", "/target:exe", `/out:${temp}`, "/r:System.Web.Extensions.dll", NATIVE_SOURCE], { encoding: "utf8", windowsHide: true });
    if (built.status !== 0) {
      rmSync(temp, { force: true });
      throw new NativeError("compile_failed", `${built.stdout}${built.stderr}`.trim().slice(0, 2000));
    }
    try {
      renameSync(temp, exe);
    } catch (error) {
      rmSync(temp, { force: true });
      if (!existsSync(exe)) throw error;
    }
  }
  return { exe, sourceSha256, exeSha256: sha256Hex(readFileSync(exe)) };
}

export type NativeResult = Record<string, unknown> & { ok: boolean };

function parse(stdout: string, status: number | null): NativeResult {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new NativeError("bad_output", `helper exited ${String(status)} without a JSON result`);
  }
  if (!isRecord(value) || typeof value.ok !== "boolean") throw new NativeError("bad_output", "helper result has no ok field");
  return value as NativeResult;
}

/** Runs a helper command to completion. A helper that is killed (fault injection) or crashes yields `ok: false, code: "no_result"`. */
export function runNative(helper: NativeHelper, args: string[], timeoutMs = 60_000): NativeResult {
  const result = spawnSync(helper.exe, args, { encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  if (result.stdout.trim() === "") return { ok: false, code: "no_result", message: `helper ended without a result (status ${String(result.status)}, signal ${String(result.signal)})` };
  return parse(result.stdout, result.status);
}

export function runNativeAsync(helper: NativeHelper, args: string[], timeoutMs: number): Promise<NativeResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(helper.exe, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (stdout.trim() === "") resolvePromise({ ok: false, code: "no_result", message: `helper ended without a result (status ${String(status)})` });
      else resolvePromise(parse(stdout, status));
    });
  });
}

export type FileInspection = { sha256: string; size: number; fileId: string; links: number; finalPath: string; streams: string[] };
export type NativeFailure = { ok: false; code: string; message: string };

export function nativeFailure(result: NativeResult): NativeFailure {
  return { ok: false, code: String(result.code ?? "unknown"), message: String(result.message ?? "") };
}

/** Reads one file under `root` through a verified, handle-held directory chain. Never follows a reparse point. */
export function inspectFile(helper: NativeHelper, root: string, rel: string, options: { maxBytes: number; contentOut?: string }): ({ ok: true } & FileInspection) | NativeFailure {
  const args = ["inspect", root, rel, String(options.maxBytes), ...(options.contentOut === undefined ? [] : [options.contentOut])];
  const result = runNative(helper, args);
  if (!result.ok) return nativeFailure(result);
  return {
    ok: true,
    sha256: String(result.sha256),
    size: Number(result.size),
    fileId: String(result.fileId),
    links: Number(result.links),
    finalPath: String(result.finalPath),
    streams: (result.streams as unknown[]).map(String)
  };
}

export type ReplaceFault = "after_verify" | "mid_write" | "after_write";

export type ReplaceOutcome = { ok: true; baselineSha256: string; newSha256: string; fileId: string; size: number } | NativeFailure;

export function replaceFile(
  helper: NativeHelper,
  input: { root: string; rel: string; expectSha256: string | null; expectFileId: string | null; contentFile: string; preImageOut: string | null; expectNewSha256?: string | null; fault?: ReplaceFault }
): ReplaceOutcome {
  const args = ["replace", input.root, input.rel, input.expectSha256 ?? "-", input.expectFileId ?? "-", input.contentFile, input.preImageOut ?? "-", input.expectNewSha256 ?? "-", ...(input.fault === undefined ? [] : [input.fault])];
  const result = runNative(helper, args);
  if (!result.ok) return nativeFailure(result);
  return { ok: true, baselineSha256: String(result.baselineSha256), newSha256: String(result.newSha256), fileId: String(result.fileId), size: Number(result.size) };
}

export type AclRule = { sid: string; type: "allow" | "deny"; rights: number; inherited: boolean };
export type AclDump = { protected: boolean; owner: string; rules: AclRule[] };

function aclResult(result: NativeResult): AclDump {
  if (!result.ok) throw new NativeError(String(result.code), String(result.message));
  return { protected: result.protected === true, owner: String(result.owner), rules: (result.rules as Record<string, unknown>[]).map((rule) => ({ sid: String(rule.sid), type: rule.type === "deny" ? "deny" : "allow", rights: Number(rule.rights), inherited: rule.inherited === true })) };
}

export const currentUserSid = (helper: NativeHelper): string => {
  const result = runNative(helper, ["info"]);
  if (!result.ok || typeof result.userSid !== "string") throw new NativeError("info_failed", "cannot determine the current user");
  return result.userSid;
};

export const aclProtect = (helper: NativeHelper, path: string, userSid: string): AclDump => aclResult(runNative(helper, ["acl-protect", path, userSid]));
export const aclGrant = (helper: NativeHelper, path: string, sid: string, rights: "read" | "modify"): AclDump => aclResult(runNative(helper, ["acl-grant", path, sid, rights]));
export const aclDump = (helper: NativeHelper, path: string): AclDump => aclResult(runNative(helper, ["acl-dump", path]));

export function createContainer(helper: NativeHelper, name: string): string {
  const result = runNative(helper, ["ac-create", name]);
  if (!result.ok) throw new NativeError(String(result.code), String(result.message));
  return String(result.sid);
}

export function deleteContainer(helper: NativeHelper, name: string): void {
  runNative(helper, ["ac-delete", name]);
}

export type ContainerRun = {
  pid: number;
  exitCode: number;
  timedOut: boolean;
  /** Processes still alive in the job when the main process ended; the helper terminates them. */
  orphansTerminated: number;
  totalProcesses: number;
  containerSid: string;
};

export type ContainerRunInput = {
  name: string;
  cwd: string;
  stdoutFile: string;
  stderrFile: string;
  timeoutMs: number;
  memoryMb: number;
  maxProcesses: number;
  envFile: string;
  exe: string;
  args: string[];
};

/** Runs a program inside the named AppContainer, in a kill-on-close Job Object that no descendant can leave. */
export async function runInContainer(helper: NativeHelper, input: ContainerRunInput): Promise<ContainerRun> {
  const result = await runNativeAsync(
    helper,
    ["ac-run", input.name, input.cwd, input.stdoutFile, input.stderrFile, String(input.timeoutMs), String(input.memoryMb), String(input.maxProcesses), input.envFile, input.exe, ...input.args],
    input.timeoutMs + 30_000
  );
  if (!result.ok) throw new NativeError(String(result.code), String(result.message));
  return {
    pid: Number(result.pid),
    exitCode: Number(result.exitCode),
    timedOut: result.timedOut === true,
    orphansTerminated: Number(result.orphansTerminated),
    totalProcesses: Number(result.totalProcesses),
    containerSid: String(result.containerSid)
  };
}

export type PipeBridge = {
  pipeName: string;
  /** The DACL the helper actually applied, read back from the pipe it created. */
  sddl: string;
  stop(): void;
};

/**
 * Starts the supervisor-side pipe bridge: a named pipe readable and writable only by the supervisor's user and the worker's
 * AppContainer package (not able to create further instances), each connection bridged to the gateway's loopback port. It lives
 * until `stop()` or until the supervisor exits (the helper ends when its stdin closes).
 */
export function startPipeBridge(helper: NativeHelper, input: { pipeName: string; containerSid: string; tcpPort: number; maxConnections?: number }): Promise<PipeBridge> {
  return new Promise((resolvePromise, reject) => {
    const child: ChildProcess = spawn(helper.exe, ["pipe-serve", input.pipeName, input.containerSid, String(input.tcpPort), String(input.maxConnections ?? 8)], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    let settled = false;
    const timer = setTimeout(() => finish(new NativeError("pipe_timeout", "the pipe bridge did not become ready")), 15_000);
    const finish = (error: Error | null, ready?: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== null) {
        child.kill();
        reject(error);
        return;
      }
      resolvePromise({
        pipeName: input.pipeName,
        sddl: String(ready?.sddl ?? ""),
        stop: () => {
          child.stdin?.end();
          setTimeout(() => child.kill(), 500).unref();
        }
      });
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      try {
        const parsed = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
        if (parsed.ok === true && parsed.ready === true) finish(null, parsed);
        else finish(new NativeError(String(parsed.code ?? "pipe_failed"), String(parsed.message ?? "the pipe bridge failed")));
      } catch {
        finish(new NativeError("pipe_bad_output", "the pipe bridge printed something that is not JSON"));
      }
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => finish(new NativeError("pipe_exited", `the pipe bridge exited with ${String(code)} before it was ready: ${buffer.trim().slice(0, 400)}`)));
  });
}
