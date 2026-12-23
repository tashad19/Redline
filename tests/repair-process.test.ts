import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { describe, it } from "node:test";
import { gitText } from "../src/repair/git.ts";
import {
  analyzeWorkerProcesses,
  parsePosixProcessList,
  parseWindowsProcessList,
  ProcessInspectionError,
  recordProcess,
  SystemProcessInspector,
  verifyRecordedProcess,
  type ProcessInfo,
  type WorkerIdentity,
  type WorkerMarkers
} from "../src/repair/process-identity.ts";

// These tests use real operating-system processes, but only ones they start themselves: a harmless idle `node` that
// carries the launch markers in its command line. Nothing else is ever signalled.
const EXE = basename(process.execPath).toLowerCase();

async function withChild(markers: WorkerMarkers, body: (child: ChildProcess, info: ProcessInfo, all: ProcessInfo[]) => Promise<void>): Promise<void> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", markers.sessionAlias, markers.storageDir, markers.cwd], { stdio: "ignore", windowsHide: true });
  try {
    const inspector = new SystemProcessInspector();
    let all: ProcessInfo[] = [];
    let info: ProcessInfo | undefined;
    for (let attempt = 0; attempt < 20 && info === undefined; attempt += 1) {
      all = await inspector.list();
      info = all.find((candidate) => candidate.pid === child.pid);
      if (info === undefined) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.ok(info, "the child must appear in the process table");
    await body(child, info, all);
  } finally {
    child.kill();
    await new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve(undefined) : child.once("exit", resolve)));
  }
}

const markers = (): WorkerMarkers => ({ sessionAlias: `rr-proc-${process.pid}-${Date.now()}`, storageDir: join(tmpdir(), "redline-proc-store"), cwd: join(tmpdir(), "redline-proc-wt") });

describe("real process inspection", () => {
  it("does not resolve Git or the process inspector through an untrusted PATH", async () => {
    const dir = mkdtempSync(join(tmpdir(), "redline-path-"));
    const originalPath = process.env.PATH;
    try {
      for (const name of ["git", "git.exe", "ps", "powershell.exe"]) writeFileSync(join(dir, name), "not an executable");
      process.env.PATH = dir;
      assert.match(gitText(process.cwd(), ["--version"]), /^git version /);
      assert.ok((await new SystemProcessInspector().list()).some((info) => info.pid === process.pid));
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists this very process with a sane creation time and a readable command line", async () => {
    const all = await new SystemProcessInspector().list();
    const me = all.find((info) => info.pid === process.pid);
    assert.ok(me);
    assert.equal(me.name.toLowerCase(), EXE);
    assert.ok(Math.abs(me.createdMs - (Date.now() - process.uptime() * 1000)) < 10_000, `creation time ${me.createdMs} is not near this process's start`);
    assert.ok(me.commandLine?.includes("node") || me.commandLine?.includes(basename(process.execPath)));
  });

  it("recognises its own live child by pid, creation time and command line", async () => {
    const m = markers();
    await withChild(m, async (_child, info, all) => {
      const identity: WorkerIdentity = { exeName: EXE, launcher: recordProcess(info), actual: null };
      assert.equal(verifyRecordedProcess(all, identity.launcher, EXE, m), "match");
      const evidence = analyzeWorkerProcesses(all, identity, m);
      assert.equal(evidence.launcher, "match");
      assert.deepEqual(evidence.live.map((p) => p.pid), [info.pid]);
      assert.deepEqual(evidence.notTheWorker, []);
    });
  });

  it("does not accept a reused pid: the same pid with a different recorded start time is not the worker", async () => {
    const m = markers();
    await withChild(m, async (_child, info, all) => {
      const recorded = { ...recordProcess(info), createdMs: info.createdMs - 3_600_000 };
      assert.equal(verifyRecordedProcess(all, recorded, EXE, m), "pid_reused");
      const evidence = analyzeWorkerProcesses(all, { exeName: EXE, launcher: recorded, actual: null }, m);
      assert.deepEqual(evidence.live, []);
      assert.deepEqual(evidence.notTheWorker.map((p) => p.pid), [info.pid]);
      assert.deepEqual(evidence.orphans, [], "a process proven to be a pid reuse is never reclassified as an orphan");
    });
  });

  it("does not accept a different command line or other markers for the same pid and start time", async () => {
    const m = markers();
    await withChild(m, async (_child, info, all) => {
      assert.equal(verifyRecordedProcess(all, { ...recordProcess(info), commandLineSha256: "0".repeat(64) }, EXE, m), "mismatch");
      assert.equal(verifyRecordedProcess(all, recordProcess(info), EXE, { ...m, sessionAlias: "someone-else" }), "mismatch");
      assert.equal(verifyRecordedProcess(all, recordProcess(info), "tirion.exe", m), "mismatch");
    });
  });

  it("finds an orphan by its launch markers when no identity was recorded, and ignores this unrelated test process", async () => {
    const m = markers();
    await withChild(m, async (_child, info, all) => {
      const evidence = analyzeWorkerProcesses(all, null, m, EXE);
      assert.deepEqual(evidence.orphans.map((p) => p.pid), [info.pid]);
      assert.equal(evidence.orphans.some((p) => p.pid === process.pid), false);
      assert.equal(evidence.live.length, 0);
    });
  });

  it("sees the worker disappear after it exits", async () => {
    const m = markers();
    let recorded: ReturnType<typeof recordProcess> | undefined;
    await withChild(m, async (_child, info) => {
      recorded = recordProcess(info);
    });
    const after = await new SystemProcessInspector().list();
    assert.ok(recorded);
    assert.equal(verifyRecordedProcess(after, recorded, EXE, m), "absent");
  });
});

describe("process table parsing", () => {
  it("parses the Windows CIM listing, including a process whose command line is hidden", () => {
    const rows = parseWindowsProcessList(JSON.stringify([{ pid: 4, ppid: 0, name: "System", createdMs: 1, cmd: null }, { pid: 10, ppid: 4, name: "tirion.exe", createdMs: 5, cmd: "tirion.exe -C x" }]));
    assert.deepEqual(rows.map((r) => [r.pid, r.commandLine]), [[4, null], [10, "tirion.exe -C x"]]);
  });
  it("refuses a malformed listing instead of guessing", () => {
    assert.throws(() => parseWindowsProcessList("not json"), ProcessInspectionError);
    assert.throws(() => parseWindowsProcessList('{"pid":1}'), ProcessInspectionError);
    assert.throws(() => parseWindowsProcessList('[{"pid":"x"}]'), ProcessInspectionError);
  });
  it("parses ps output, deriving creation time from elapsed seconds", () => {
    const rows = parsePosixProcessList("  100     1    60 tirion /usr/bin/tirion -C /w --session-id rr\n  garbage\n", 1_000_000);
    assert.deepEqual(rows, [{ pid: 100, ppid: 1, createdMs: 940_000, name: "tirion", commandLine: "/usr/bin/tirion -C /w --session-id rr" }]);
    assert.deepEqual(parsePosixProcessList("  2  1  3 /usr/bin/node    node -e x\n  3  1  0 node    ", 10_000), [
      { pid: 2, ppid: 1, createdMs: 7_000, name: "node", commandLine: "node -e x" },
      { pid: 3, ppid: 1, createdMs: 10_000, name: "node", commandLine: null }
    ]);
    assert.deepEqual(parsePosixProcessList(`  4  1  0 node ${" ".repeat(20_000)}bad\u2028x`, 10_000), []);
  });
});
