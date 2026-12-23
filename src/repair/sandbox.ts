import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { git } from "./git.ts";
import { normalizeRepoPath, PathPolicyError } from "./paths.ts";
import {
  aclDump,
  aclGrant,
  aclProtect,
  createContainer,
  currentUserSid,
  deleteContainer,
  inspectFile,
  runInContainer,
  type ContainerRun,
  type NativeHelper
} from "./winnative.ts";
import { compareCodeUnits, sha256Hex } from "./util.ts";

/**
 * The worker's operating-system boundary: a Windows AppContainer (no capabilities, so no network and no access to anything an
 * ACL does not grant its package SID) inside a kill-on-close Job Object. The supervisor's directory is protected so that neither
 * the AppContainer package nor ALL APPLICATION PACKAGES can read or write it.
 *
 * What this does NOT provide: protection from other processes running as the same Windows user (they hold the same token as the
 * supervisor), a separate service principal (that needs an elevated, one-time setup), or any network or credential policy.
 */

export type WorkerLayout = {
  repairId: string;
  base: string;
  supervisorDir: string;
  snapshotDir: string;
  scratchDir: string;
  homeDir: string;
  runtimeDir: string;
  containerName: string;
  containerSid: string;
  userSid: string;
};

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxError";
  }
}

const REPAIR_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SECRET_ENV_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|APIKEY|API_KEY|PRIVATE|AUTH|COOKIE|SESSION_KEY|_KEY$)/i;
const SECRET_PATH = [/(^|\/)\.env/i, /\.(pem|key|p12|pfx|jks|keystore)$/i, /(^|\/)(id_rsa|id_ed25519|credentials(\.json)?|secrets?(\.[a-z]+)?)$/i, /(^|\/)\.(npmrc|netrc|git-credentials)$/i];

export const isSecretPath = (path: string): boolean => SECRET_PATH.some((pattern) => pattern.test(path));

export function containerNameFor(repairId: string): string {
  return `redline-${sha256Hex(repairId).slice(0, 24)}`;
}

/** Creates the AppContainer profile and the four directories with their ACLs. Existing directories are refused. */
export function prepareWorkerLayout(helper: NativeHelper, input: { base: string; repairId: string }): WorkerLayout {
  if (!REPAIR_ID.test(input.repairId)) throw new SandboxError("invalid repair id");
  const root = resolve(input.base, input.repairId);
  const layout: WorkerLayout = {
    repairId: input.repairId,
    base: root,
    supervisorDir: join(root, "supervisor"),
    snapshotDir: join(root, "snapshot"),
    scratchDir: join(root, "scratch"),
    homeDir: join(root, "home"),
    runtimeDir: join(root, "runtime"),
    containerName: containerNameFor(input.repairId),
    containerSid: "",
    userSid: currentUserSid(helper)
  };
  mkdirSync(root, { recursive: true });
  for (const dir of [layout.supervisorDir, layout.snapshotDir, layout.scratchDir, layout.homeDir, layout.runtimeDir]) {
    try {
      mkdirSync(dir);
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") throw new SandboxError(`${dir} already exists; a repair environment is never reused`);
      throw error;
    }
  }
  layout.containerSid = createContainer(helper, layout.containerName);
  aclProtect(helper, layout.supervisorDir, layout.userSid);
  aclGrant(helper, layout.snapshotDir, layout.containerSid, "read");
  aclGrant(helper, layout.runtimeDir, layout.containerSid, "read");
  aclGrant(helper, layout.scratchDir, layout.containerSid, "modify");
  aclGrant(helper, layout.homeDir, layout.containerSid, "modify");
  return layout;
}

/** Reads the supervisor directory's real DACL back and lists every way the worker could still reach it. Empty means none was found. */
export function supervisorExposure(helper: NativeHelper, layout: WorkerLayout): string[] {
  const dump = aclDump(helper, layout.supervisorDir);
  const problems: string[] = [];
  if (!dump.protected) problems.push("the supervisor DACL still inherits entries from its parent");
  const allowed = new Set([layout.userSid, "S-1-5-18", "S-1-5-32-544"]);
  for (const rule of dump.rules) {
    if (rule.type === "allow" && !allowed.has(rule.sid)) problems.push(`${rule.sid} is granted access to the supervisor directory`);
    if (rule.sid === layout.containerSid || rule.sid === "S-1-15-2-1" || rule.sid === "S-1-1-0" || rule.sid === "S-1-5-11" || rule.sid === "S-1-5-32-545") {
      if (rule.type === "allow") problems.push(`${rule.sid} (container, all packages, Everyone, Authenticated Users or Users) has access`);
    }
  }
  return problems;
}

export function removeWorkerLayout(helper: NativeHelper, layout: WorkerLayout): void {
  deleteContainer(helper, layout.containerName);
  rmSync(layout.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export type SnapshotEntry = { path: string; sha256: string; size: number; fileId: string };
export type SnapshotManifest = { files: SnapshotEntry[]; excluded: { path: string; reason: string }[]; treeSha256: string };

const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_SNAPSHOT_FILES = 5_000;

/**
 * Copies the tracked files of the authoritative worktree into the read-only snapshot and the writable scratch copy, reading each
 * source through the handle-based helper (so an ADS, hard link, reparse point or oversized file is excluded, never followed).
 * The returned manifest is the supervisor's trusted baseline: the broker authorizes against it, never against anything the
 * worker reports. A file listed in `required` that cannot be snapshotted is an error.
 */
export function createSourceSnapshot(helper: NativeHelper, layout: WorkerLayout, input: { worktree: string; required: readonly string[] }): SnapshotManifest {
  const listed = git(input.worktree, ["ls-files", "-z", "--cached", "--full-name"]).toString("utf8").split("\0").filter((entry) => entry !== "");
  if (listed.length > MAX_SNAPSHOT_FILES) throw new SandboxError(`the repository tracks more than ${MAX_SNAPSHOT_FILES} files`);
  const files: SnapshotEntry[] = [];
  const excluded: { path: string; reason: string }[] = [];
  let total = 0;
  for (const path of [...listed].sort(compareCodeUnits)) {
    try {
      normalizeRepoPath(path);
    } catch (error) {
      excluded.push({ path, reason: error instanceof PathPolicyError ? error.message : "unsupported path" });
      continue;
    }
    if (isSecretPath(path)) {
      excluded.push({ path, reason: "secret-like path" });
      continue;
    }
    const target = join(layout.snapshotDir, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    const read = inspectFile(helper, input.worktree, path, { maxBytes: MAX_SNAPSHOT_FILE_BYTES, contentOut: target });
    if (!read.ok) {
      excluded.push({ path, reason: `${read.code}: ${read.message}` });
      continue;
    }
    total += read.size;
    if (total > MAX_SNAPSHOT_TOTAL_BYTES) throw new SandboxError("the snapshot exceeds its size limit");
    files.push({ path, sha256: read.sha256, size: read.size, fileId: read.fileId });
  }
  for (const required of input.required) {
    if (!files.some((file) => file.path === required)) {
      const why = excluded.find((entry) => entry.path === required)?.reason ?? "not tracked";
      throw new SandboxError(`required file ${required} cannot be snapshotted: ${why}`);
    }
  }
  for (const file of files) {
    const to = join(layout.scratchDir, ...file.path.split("/"));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(layout.snapshotDir, ...file.path.split("/")), to);
  }
  const treeSha256 = sha256Hex(JSON.stringify(files.map((file) => [file.path, file.sha256])));
  return { files, excluded, treeSha256 };
}

export function addRuntimeFile(layout: WorkerLayout, source: string, name: string): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new SandboxError("invalid runtime file name");
  const target = join(layout.runtimeDir, name);
  copyFileSync(source, target);
  return target;
}

/** The only environment a worker gets: a fixed system subset plus worker-private locations. Credential-like names are refused. */
export function buildContainerEnv(layout: WorkerLayout, extra: Record<string, string> = {}): Record<string, string> {
  const system = process.env.SystemRoot ?? "C:\\Windows";
  const env: Record<string, string> = {
    SystemRoot: system,
    windir: system,
    PATH: `${system}\\system32;${system}`,
    ComSpec: `${system}\\system32\\cmd.exe`,
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    TEMP: join(layout.homeDir, "tmp"),
    TMP: join(layout.homeDir, "tmp"),
    LOCALAPPDATA: join(layout.homeDir, "local"),
    APPDATA: join(layout.homeDir, "roaming"),
    USERPROFILE: layout.homeDir,
    HOME: layout.homeDir
  };
  for (const [name, value] of Object.entries(extra)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || SECRET_ENV_NAME.test(name)) throw new SandboxError(`environment variable ${name} is not allowed for a worker`);
    if (/[\0\r\n]/.test(value)) throw new SandboxError(`environment variable ${name} has an invalid value`);
    env[name] = value;
  }
  for (const dir of [env.TEMP, env.LOCALAPPDATA, env.APPDATA]) mkdirSync(dir as string, { recursive: true });
  return env;
}

export type WorkerRunInput = {
  helper: NativeHelper;
  layout: WorkerLayout;
  /** Distinguishes output files; an existing name is never overwritten. */
  attempt: string;
  exe: string;
  args: string[];
  cwd?: string;
  timeoutMs: number;
  memoryMb?: number;
  maxProcesses?: number;
  env?: Record<string, string>;
  /**
   * Name of the supervisor-created pipe (see `startPipeBridge`). When set, the worker is started by the in-container relay, which
   * gives it a loopback HTTPS_PROXY that reaches only that pipe. Without it the container has no network path at all.
   */
  relayPipe?: string;
};

export type WorkerRun = ContainerRun & { stdoutFile: string; stderrFile: string; envFile: string };

export async function runWorkerInContainer(input: WorkerRunInput): Promise<WorkerRun> {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(input.attempt)) throw new SandboxError("invalid attempt name");
  const stdoutFile = join(input.layout.supervisorDir, `worker-${input.attempt}.stdout`);
  const stderrFile = join(input.layout.supervisorDir, `worker-${input.attempt}.stderr`);
  const envFile = join(input.layout.supervisorDir, `worker-${input.attempt}.env`);
  const env = buildContainerEnv(input.layout, input.env);
  writeFileSync(envFile, `${Object.entries(env).map(([name, value]) => `${name}=${value}`).join("\n")}\n`, { flag: "wx" });
  let exe = input.exe;
  let args = input.args;
  if (input.relayPipe !== undefined) {
    exe = join(input.layout.runtimeDir, "redline-init.exe");
    if (!existsSync(exe)) copyFileSync(input.helper.exe, exe);
    args = ["worker-init", input.relayPipe, input.exe, ...input.args];
  }
  const run = await runInContainer(input.helper, {
    name: input.layout.containerName,
    cwd: input.cwd ?? input.layout.scratchDir,
    stdoutFile,
    stderrFile,
    timeoutMs: input.timeoutMs,
    memoryMb: input.memoryMb ?? 2048,
    maxProcesses: input.maxProcesses ?? 32,
    envFile,
    exe,
    args
  });
  return { ...run, stdoutFile, stderrFile, envFile };
}

export const readUtf8 = (path: string): string => readFileSync(path, "utf8");
