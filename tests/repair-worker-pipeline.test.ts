import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { inspectJournal } from "../src/repair/broker-journal.ts";
import { RepairBroker } from "../src/repair/broker.ts";
import { addRuntimeFile, containerNameFor, prepareWorkerLayout, removeWorkerLayout, type WorkerLayout } from "../src/repair/sandbox.ts";
import { ACCEPTANCE_BLOCKERS, runBrokeredRepair, type BrokeredRepairInput, type BrokeredRepairResult } from "../src/repair/supervisor.ts";
import { isRecord, sha256Hex } from "../src/repair/util.ts";
import { deleteContainer, ensureNativeHelper, type NativeHelper } from "../src/repair/winnative.ts";
import { makeRepo, type TestRepo } from "./repair-helpers.ts";

// The worker in these tests is a SCRIPTED STAND-IN run through `node -e` inside the real AppContainer and Job Object. It is
// not Tirion and says nothing about Tirion. What is real: the container, the job, the snapshot, the harvest, the broker, the
// journal and the native file operations. The pipeline never accepts a repair; every result carries `accepted: false`.
const windows = process.platform === "win32";
const base = windows ? mkdtempSync(join(tmpdir(), "redline-pipeline-")) : "";
let helper: NativeHelper;
let counter = 0;
before(() => {
  if (windows) helper = ensureNativeHelper();
});
after(() => {
  if (windows) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const PLAN = sha256Hex("pipeline plan");
const SOURCE = "export function eta(day) {\n  return day + 1;\n}\n";
const EDIT = "const fs=require('fs');const p='src/eta.js';fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace('day + 1','day + 2'));";

type Context = { worktree: string; journalPath: string; supervisorDir: string };
type Attempt = { repo: TestRepo; layout: WorkerLayout; result: BrokeredRepairResult; journalPath: string; cleanup: () => void };

async function attempt(script: string | ((context: Context) => string), options: { timeoutMs?: number; editable?: string[]; hooks?: BrokeredRepairInput["hooks"] } = {}): Promise<Attempt> {
  const repo = makeRepo("plain", options.editable ?? ["src/eta.js"]);
  const repairId = `pipe-${process.pid}-${(counter += 1)}`;
  const layout = prepareWorkerLayout(helper, { base, repairId });
  const nodeExe = addRuntimeFile(layout, process.execPath, "node.exe");
  const journalPath = join(layout.supervisorDir, "broker.journal.json");
  const code = typeof script === "string" ? script : script({ worktree: repo.worktree, journalPath, supervisorDir: layout.supervisorDir });
  const result = await runBrokeredRepair({
    helper,
    layout,
    worktree: repo.worktree,
    repairId,
    planDigest: PLAN,
    scope: repo.scope,
    journalPath,
    worker: { exe: nodeExe, args: ["-e", code], timeoutMs: options.timeoutMs ?? 60_000 },
    ...(options.hooks ? { hooks: options.hooks } : {})
  });
  return { repo, layout, result, journalPath, cleanup: () => { removeWorkerLayout(helper, layout); repo.cleanup(); } };
}

const unchangedExceptEta = (repo: TestRepo): void => {
  assert.equal(readFileSync(repo.at("src/other.js"), "utf8"), "export const other = 1;\n");
  assert.equal(readFileSync(repo.at("tests/eta.test.js"), "utf8"), "import { eta } from '../src/eta.js';\nconsole.log(eta(1));\n");
};

describe("brokered repair pipeline (real container, scripted stand-in worker)", { skip: !windows }, () => {
  it("applies an authorized edit made inside the container, only after the worker is gone, and never accepts it", async () => {
    const a = await attempt(EDIT);
    try {
      assert.equal(a.result.status, "applied_and_verified", JSON.stringify(a.result.reasons));
      assert.equal(a.result.accepted, false);
      assert.deepEqual(a.result.acceptanceBlockers, ACCEPTANCE_BLOCKERS);
      assert.equal(readFileSync(a.repo.at("src/eta.js"), "utf8"), "export function eta(day) {\n  return day + 2;\n}\n");
      unchangedExceptEta(a.repo);
      const inspection = inspectJournal(a.journalPath);
      assert.equal(inspection.status, "ok");
      if (inspection.status === "ok") {
        const kinds = inspection.records.map((record) => record.kind);
        for (const kind of ["worker_launch_intended", "worker_exited", "harvested", "received", "validated", "staged", "apply_intended", "applied", "verified"]) assert.ok(kinds.includes(kind as never), kind);
        assert.ok(kinds.indexOf("worker_launch_intended") < kinds.indexOf("worker_exited") && kinds.indexOf("worker_exited") < kinds.indexOf("received"));
      }
    } finally {
      a.cleanup();
    }
  });

  it("reports no change when the worker changes nothing", async () => {
    const a = await attempt("console.log('thinking')");
    try {
      assert.equal(a.result.status, "no_changes");
      assert.equal(readFileSync(a.repo.at("src/eta.js"), "utf8"), SOURCE);
    } finally {
      a.cleanup();
    }
  });

  it("applies nothing from a worker that crashes or is killed at its deadline, even if it edited the file first", async () => {
    const failed = await attempt(`${EDIT} process.exit(7);`);
    const slow = await attempt(`${EDIT} setInterval(()=>{},1000);`, { timeoutMs: 4_000 });
    try {
      assert.equal(failed.result.status, "worker_failed");
      assert.equal(slow.result.status, "worker_failed");
      assert.equal(slow.result.run?.timedOut, true);
      assert.equal(readFileSync(failed.repo.at("src/eta.js"), "utf8"), SOURCE);
      assert.equal(readFileSync(slow.repo.at("src/eta.js"), "utf8"), SOURCE);
    } finally {
      failed.cleanup();
      slow.cleanup();
    }
  });

  const violations: [string, string, string][] = [
    ["a changed test file", `${EDIT} require('fs').appendFileSync('tests/eta.test.js','// weakened\\n');`, "unauthorized_modification"],
    ["a changed unrelated source file", `${EDIT} require('fs').writeFileSync('src/other.js','export const other = 2;\\n');`, "unauthorized_modification"],
    ["a changed manifest", `${EDIT} require('fs').appendFileSync('package.json',' ');`, "unauthorized_modification"],
    ["a new file", `${EDIT} require('fs').writeFileSync('src/new.js','export const n = 1;\\n');`, "file_created"],
    ["a new directory", `${EDIT} require('fs').mkdirSync('extra');`, "directory_created"],
    ["a deleted authorized file", "require('fs').unlinkSync('src/eta.js');", "file_deleted"],
    ["a renamed authorized file", "require('fs').renameSync('src/eta.js','src/eta2.js');", "file_deleted"],
    ["a hard link to the authorized file", `${EDIT} require('fs').linkSync('src/eta.js','src/alias.js');`, "scratch_hard_links"],
    ["an alternate data stream on the authorized file", `${EDIT} require('fs').writeFileSync('src/eta.js:hidden','payload');`, "scratch_alternate_streams"]
  ];
  for (const [name, script, code] of violations) {
    it(`voids the whole run and applies nothing when the worker leaves ${name}`, async () => {
      const a = await attempt(script);
      try {
        assert.equal(a.result.status, "rejected_violations", JSON.stringify(a.result));
        assert.ok(a.result.violations.some((violation) => violation.code === code || violation.code.includes(code)), JSON.stringify(a.result.violations));
        assert.equal(readFileSync(a.repo.at("src/eta.js"), "utf8"), SOURCE, "the authorized edit is voided too");
        unchangedExceptEta(a.repo);
      } finally {
        a.cleanup();
      }
    });
  }

  it("applies nothing when the worker replaces the source directory with a junction or the OS denies its creation", async () => {
    const a = await attempt(`
      const fs=require('fs'),path=require('path');
      fs.rmSync('src',{recursive:true});
      fs.mkdirSync('decoy');
      fs.writeFileSync('decoy/eta.js','export const eta = 99;\\n');
      try { fs.symlinkSync(path.join(process.cwd(),'decoy'),'src','junction'); }
      catch(error) {
        if (error.syscall !== 'symlink' || !['EPERM','EACCES'].includes(error.code)) throw error;
        console.log(JSON.stringify({ operation: 'junction', blockedByOs: true, code: error.code }));
        process.exit(73);
      }
    `);
    try {
      const run = a.result.run;
      assert.ok(run);
      const stderr = readFileSync(run.stderrFile, "utf8");
      if (a.result.status === "worker_failed") {
        assert.equal(run.exitCode, 73, stderr);
        const reported: unknown = JSON.parse(readFileSync(run.stdoutFile, "utf8"));
        assert.ok(isRecord(reported));
        assert.ok(reported.code === "EPERM" || reported.code === "EACCES");
        assert.deepEqual(reported, { operation: "junction", blockedByOs: true, code: reported.code });
        assert.deepEqual(a.result.decisions, []);
      } else {
        assert.equal(a.result.status, "rejected_violations", stderr);
        assert.ok(a.result.violations.some((violation) => violation.code.includes("reparse_point")), JSON.stringify(a.result.violations));
      }
      assert.equal(a.result.accepted, false);
      assert.equal(readFileSync(a.repo.at("src/eta.js"), "utf8"), SOURCE, "no attempted attack may change the authoritative source");
      unchangedExceptEta(a.repo);
    } finally {
      a.cleanup();
    }
  });

  it("voids the run when a junction to a decoy OUTSIDE the scratch replaces the source directory (planted by the test after the worker exits)", async () => {
    const decoy = join(base, `decoy-${(counter += 1)}`);
    mkdirSync(decoy, { recursive: true });
    writeFileSync(join(decoy, "eta.js"), "export function eta(day) {\n  return day + 99;\n}\n");
    const repo = makeRepo("plain");
    const repairId = `junc-${process.pid}-${(counter += 1)}`;
    const layout = prepareWorkerLayout(helper, { base, repairId });
    try {
      const nodeExe = addRuntimeFile(layout, process.execPath, "node.exe");
      const result = await runBrokeredRepair({
        helper,
        layout,
        worktree: repo.worktree,
        repairId,
        planDigest: PLAN,
        scope: repo.scope,
        journalPath: join(layout.supervisorDir, "broker.journal.json"),
        worker: { exe: nodeExe, args: ["-e", "process.exit(0);"], timeoutMs: 30_000 },
        hooks: {
          at: (point) => {
            if (point !== "after_worker_exit") return;
            rmSync(join(layout.scratchDir, "src"), { recursive: true });
            symlinkSync(decoy, join(layout.scratchDir, "src"), "junction");
          }
        }
      });
      assert.equal(result.status, "rejected_violations", JSON.stringify(result.reasons));
      assert.ok(result.violations.some((violation) => violation.code === "reparse_point" || violation.code.startsWith("scratch_")), JSON.stringify(result.violations));
      assert.equal(readFileSync(repo.at("src/eta.js"), "utf8"), SOURCE);
      assert.equal(readFileSync(join(decoy, "eta.js"), "utf8").includes("day + 99"), true, "nothing was written through the junction");
    } finally {
      rmSync(join(layout.scratchDir, "src"), { recursive: true, force: true });
      removeWorkerLayout(helper, layout);
      repo.cleanup();
    }
  });

  it("rejects, rather than applies, an authorized edit that exceeds the line budget", async () => {
    const a = await attempt("const fs=require('fs');fs.appendFileSync('src/eta.js','// filler\\n'.repeat(120));");
    try {
      assert.equal(a.result.status, "rejected_proposals");
      assert.ok(a.result.reasons.join(" ").includes("too_many_lines"));
      assert.equal(readFileSync(a.repo.at("src/eta.js"), "utf8"), SOURCE);
    } finally {
      a.cleanup();
    }
  });

  it("cannot reach the authoritative worktree, the journal or the staging area from the container, whatever it tries", async () => {
    const a = await attempt(({ worktree, journalPath, supervisorDir }) => `
      const fs=require('fs');const r={};
      const t=(k,f)=>{try{f();r[k]='ok';}catch(e){r[k]=e.code||'err';}};
      t('worktree',()=>fs.writeFileSync(${JSON.stringify(join(worktree, "src", "eta.js"))},'pwned'));
      t('worktreeCreate',()=>fs.writeFileSync(${JSON.stringify(join(worktree, "src", "evil.js"))},'x'));
      t('worktreeAds',()=>fs.writeFileSync(${JSON.stringify(join(worktree, "src", "eta.js"))}+':s','x'));
      t('worktreeGit',()=>fs.writeFileSync(${JSON.stringify(join(worktree, ".git", "hooks", "pre-commit"))},'x'));
      t('journalWrite',()=>fs.writeFileSync(${JSON.stringify(journalPath)},'{}'));
      t('journalDelete',()=>fs.unlinkSync(${JSON.stringify(journalPath)}));
      t('journalAds',()=>fs.writeFileSync(${JSON.stringify(journalPath)}+':s','x'));
      t('supervisorList',()=>fs.readdirSync(${JSON.stringify(supervisorDir)}));
      fs.writeFileSync('probe.json',JSON.stringify(r));`);
    try {
      const probe = JSON.parse(readFileSync(join(a.layout.scratchDir, "probe.json"), "utf8")) as Record<string, string>;
      for (const [name, outcome] of Object.entries(probe)) assert.ok(["EPERM", "EACCES"].includes(outcome), `${name} -> ${outcome}`);
      assert.equal(Object.keys(probe).length, 8);
      assert.equal(readFileSync(a.repo.at("src/eta.js"), "utf8"), SOURCE);
      assert.equal(existsSync(a.repo.at("src/evil.js")), false);
      assert.equal(inspectJournal(a.journalPath).status, "ok", "the journal is intact");
    } finally {
      a.cleanup();
    }
  });

  it("refuses to reuse a repair's environment or journal, so a second worker launch cannot happen", async () => {
    const a = await attempt(EDIT);
    try {
      assert.throws(() => prepareWorkerLayout(helper, { base, repairId: a.layout.repairId }), /never reused/);
      assert.throws(() => RepairBroker.init({ repairId: a.layout.repairId, planDigest: PLAN, scope: a.repo.scope, authoritativeRoot: a.repo.worktree, baseline: [], journalPath: a.journalPath, stagingDir: join(a.layout.supervisorDir, "staging"), helper }));
    } finally {
      a.cleanup();
    }
  });
});

describe("brokered repair: supervisor killed while the worker runs (real process kill)", { skip: !windows }, () => {
  it("leaves the authoritative tree untouched, records the launch intent, and recovery never relaunches", async () => {
    const repo = makeRepo("plain");
    const repairId = `kill-${process.pid}-${(counter += 1)}`;
    const child = join(dirname(fileURLToPath(import.meta.url)), "supervisor-crash-child.ts");
    // The worker sleeps, edits its scratch copy and exits after the supervisor is already dead.
    const script = "setTimeout(()=>{const fs=require('fs');const p='src/eta.js';fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace('day + 1','day + 2'));process.exit(0);},4000);";
    const spec = { base, repairId, worktree: repo.worktree, planDigest: PLAN, script, killAfterMs: 1500, timeoutMs: 30_000 };
    const killed = spawnSync(process.execPath, [child, JSON.stringify(spec)], { encoding: "utf8", timeout: 60_000 });
    const childReport = `status=${String(killed.status)} signal=${String(killed.signal)} error=${String(killed.error)} stderr=${killed.stderr.slice(0, 1500)}`;
    assert.notEqual(killed.status, 0, childReport);
    const root = join(base, repairId);
    const journalPath = join(root, "supervisor", "broker.journal.json");
    try {
      const inspection = inspectJournal(journalPath);
      assert.equal(inspection.status, "ok", childReport);
      if (inspection.status === "ok") {
        const kinds = inspection.records.map((record) => record.kind);
        assert.ok(kinds.includes("worker_launch_intended"));
        assert.ok(!kinds.includes("worker_exited"), "the supervisor died before it could record the exit");
        assert.ok(!kinds.includes("applied"));
      }
      await new Promise((resolve) => setTimeout(resolve, 6000));
      assert.equal(readFileSync(repo.at("src/eta.js"), "utf8"), SOURCE, "nothing reaches the authoritative tree without the broker");
      assert.throws(() => prepareWorkerLayout(helper, { base, repairId }), /never reused/);
      assert.equal(readFileSync(join(root, "scratch", "src", "eta.js"), "utf8"), SOURCE, "the worker died with its supervisor: it never reached its delayed edit");
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      removeWorkerLayoutBestEffort(repairId);
      repo.cleanup();
    }
  });
});

function removeWorkerLayoutBestEffort(repairId: string): void {
  try {
    deleteContainer(helper, containerNameFor(repairId));
    rmSync(join(base, repairId), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Best effort: the temporary directory is removed again in after().
  }
}
