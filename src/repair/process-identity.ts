import { spawnSync } from "node:child_process";
import { sha256Hex } from "./util.ts";

export type ProcessInfo = { pid: number; ppid: number; name: string; createdMs: number; commandLine: string | null };

/** A snapshot of every process, taken in one call so that parent links and creation times are mutually consistent. */
export interface ProcessInspector {
  list(): Promise<ProcessInfo[]>;
}

export class ProcessInspectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProcessInspectionError";
  }
}

/** Strings that must all appear in the command line of any process belonging to one worker launch. */
export type WorkerMarkers = { sessionAlias: string; storageDir: string; cwd: string };

export type RecordedProcess = { pid: number; createdMs: number; commandLineSha256: string };

export type WorkerIdentity = {
  exeName: string;
  launcher: RecordedProcess;
  /** The real Tirion process, a child of the launcher. Absent until it has been observed. */
  actual: RecordedProcess | null;
};

export const CREATION_TIME_TOLERANCE_MS = 2_000;

export function recordProcess(info: ProcessInfo): RecordedProcess {
  if (info.commandLine === null) throw new ProcessInspectionError(`the command line of pid ${info.pid} is not readable, so its identity cannot be recorded`);
  return { pid: info.pid, createdMs: info.createdMs, commandLineSha256: sha256Hex(info.commandLine) };
}

export type IdentityVerdict =
  | "match" // same pid, same creation time, same command line: the recorded process
  | "absent" // no process has that pid
  | "pid_reused" // the pid now belongs to a process created at a different time
  | "mismatch" // same pid and start time but a different program or command line
  | "unverifiable"; // the command line cannot be read, so nothing can be concluded

const hasMarkers = (info: ProcessInfo, markers: WorkerMarkers): boolean =>
  info.commandLine !== null &&
  info.commandLine.includes(markers.sessionAlias) &&
  info.commandLine.toLowerCase().includes(markers.storageDir.toLowerCase()) &&
  info.commandLine.toLowerCase().includes(markers.cwd.toLowerCase());

export function verifyRecordedProcess(snapshot: readonly ProcessInfo[], recorded: RecordedProcess, exeName: string, markers: WorkerMarkers): IdentityVerdict {
  const found = snapshot.find((info) => info.pid === recorded.pid);
  if (found === undefined) return "absent";
  if (Math.abs(found.createdMs - recorded.createdMs) > CREATION_TIME_TOLERANCE_MS) return "pid_reused";
  if (found.commandLine === null) return "unverifiable";
  if (found.name.toLowerCase() !== exeName.toLowerCase()) return "mismatch";
  if (sha256Hex(found.commandLine) !== recorded.commandLineSha256 || !hasMarkers(found, markers)) return "mismatch";
  return "match";
}

export type ProcessEvidence = {
  launcher: IdentityVerdict | "not_recorded";
  actual: IdentityVerdict | "not_recorded";
  /** Verified-worker processes that are running now (launcher and/or actual). */
  live: ProcessInfo[];
  /** Descendants of a verified worker process, e.g. the sandbox spawner, a shell and the command it runs. */
  descendants: ProcessInfo[];
  /**
   * Tirion processes carrying this launch's markers that are not a verified recorded process: typically the real process whose
   * launcher died, or one that was never recorded. They are treated as the worker still running.
   */
  orphans: ProcessInfo[];
  /** Same-pid processes that are provably not the worker (pid reuse). Reported, never touched. */
  notTheWorker: ProcessInfo[];
};

/** Identifies every process that belongs to a worker launch without trusting a bare pid. Pure over its inputs. */
export function analyzeWorkerProcesses(snapshot: readonly ProcessInfo[], identity: WorkerIdentity | null, markers: WorkerMarkers, exeNameOverride?: string): ProcessEvidence {
  const exeName = (exeNameOverride ?? identity?.exeName ?? "tirion.exe").toLowerCase();
  const verdictOf = (recorded: RecordedProcess | null): IdentityVerdict | "not_recorded" =>
    recorded === null ? "not_recorded" : verifyRecordedProcess(snapshot, recorded, exeName, markers);
  const launcher = verdictOf(identity?.launcher ?? null);
  const actual = verdictOf(identity?.actual ?? null);
  const live: ProcessInfo[] = [];
  const notTheWorker: ProcessInfo[] = [];
  for (const [verdict, recorded] of [[launcher, identity?.launcher ?? null], [actual, identity?.actual ?? null]] as const) {
    if (recorded === null) continue;
    const info = snapshot.find((candidate) => candidate.pid === recorded.pid);
    if (info === undefined) continue;
    if (verdict === "match") live.push(info);
    else if (verdict === "pid_reused") notTheWorker.push(info);
  }
  const trustedPids = new Set(live.map((info) => info.pid));
  const orphans = snapshot.filter((info) => !trustedPids.has(info.pid) && info.name.toLowerCase() === exeName && hasMarkers(info, markers) && !notTheWorker.includes(info));

  // A descendant must be created no earlier than its parent, so a reused parent pid cannot pull in an unrelated tree.
  const byPid = new Map(snapshot.map((info) => [info.pid, info]));
  const roots = new Set([...live, ...orphans].map((info) => info.pid));
  const descendants: ProcessInfo[] = [];
  for (const info of snapshot) {
    if (roots.has(info.pid)) continue;
    let cursor: ProcessInfo | undefined = info;
    for (let depth = 0; depth < 32 && cursor !== undefined; depth += 1) {
      const parent: ProcessInfo | undefined = byPid.get(cursor.ppid);
      if (parent === undefined || parent.createdMs > cursor.createdMs + CREATION_TIME_TOLERANCE_MS) break;
      if (roots.has(parent.pid)) {
        descendants.push(info);
        break;
      }
      cursor = parent;
    }
  }
  return { launcher, actual, live, descendants, orphans, notTheWorker };
}

const POWERSHELL_LIST =
  "$ErrorActionPreference='Stop';" +
  "$rows = Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; name=[string]$_.Name; createdMs=[DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds(); cmd=$_.CommandLine } };" +
  "ConvertTo-Json -InputObject @($rows) -Compress -Depth 3";

export function parseWindowsProcessList(json: string): ProcessInfo[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new ProcessInspectionError(`the process list is not valid JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(parsed)) throw new ProcessInspectionError("the process list is not an array");
  return parsed.map((row) => {
    const r = row as Record<string, unknown>;
    if (typeof r.pid !== "number" || typeof r.ppid !== "number" || typeof r.name !== "string" || typeof r.createdMs !== "number") {
      throw new ProcessInspectionError("a process row is missing a field");
    }
    return { pid: r.pid, ppid: r.ppid, name: r.name, createdMs: r.createdMs, commandLine: typeof r.cmd === "string" ? r.cmd : null };
  });
}

/** `ps -axww -o pid=,ppid=,etimes=,comm=,args=` output. Creation time is derived from elapsed seconds, so it is accurate to about a second. */
export function parsePosixProcessList(text: string, nowMs: number): ProcessInfo[] {
  const rows: ProcessInfo[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+(\S.*)?)?$/.exec(line);
    if (match === null) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), createdMs: nowMs - Number(match[3]) * 1000, name: (match[4] as string).split("/").pop() as string, commandLine: match[5] || null });
  }
  return rows;
}

/** Reads the real process table: PowerShell's CIM on Windows, `ps` elsewhere. Any failure throws, and the caller must escalate. */
export class SystemProcessInspector implements ProcessInspector {
  async list(): Promise<ProcessInfo[]> {
    if (process.platform === "win32") {
      const result = spawnSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_LIST], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 60_000 });
      if (result.error || result.status !== 0) throw new ProcessInspectionError(`cannot list processes: ${result.error?.message ?? result.stderr.trim().slice(0, 200)}`);
      return parseWindowsProcessList(result.stdout);
    }
    const result = spawnSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,etimes=,comm=,args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
    if (result.error || result.status !== 0) throw new ProcessInspectionError(`cannot list processes: ${result.error?.message ?? result.stderr.trim().slice(0, 200)}`);
    return parsePosixProcessList(result.stdout, Date.now());
  }
}
