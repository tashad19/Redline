import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import { STAGES } from "../src/engine/types.ts";
import { checkpointPhase, cleanupRun, logOf, newRunId, runCli, runPath, runsDir, startCli, stageCounts, waitForLog } from "./helpers.ts";

// These tests terminate and restart real operating-system processes. State survives only through files in runs/.

const created: string[] = [];
function freshRun(label: string): string {
  const runId = newRunId(label);
  created.push(runId);
  return runId;
}
after(() => created.forEach(cleanupRun));

const base = (runId: string) => ["--run-id", runId, "--runs-dir", runsDir];
const pids = (runId: string) => new Set(logOf(runId).map((record) => record.pid));

describe("crash recovery with real process termination", { concurrency: 4 }, () => {
  for (const [index, stage] of STAGES.entries()) {
    it(`resumes after the process kills itself inside ${stage}`, { timeout: 60_000 }, async () => {
      const runId = freshRun(`crash-${stage}`);

      const crashed = await runCli([...base(runId), "--crash-during", stage]);
      assert.notEqual(crashed.code, 0, "the crashing process must not exit cleanly");
      const afterCrash = logOf(runId);
      assert.ok(afterCrash.some((record) => record.event === "interrupt.kill" && record.stage === stage));
      assert.equal(afterCrash.some((record) => record.event === "process.finished"), false, "no clean shutdown happened");
      assert.equal(existsSync(runPath(runId, "morning-report.md")), false);
      const crashPid = afterCrash[0]?.pid;

      const resumed = await runCli(base(runId));
      assert.equal(resumed.code, 0, resumed.stderr);
      assert.match(resumed.stdout, /resumed from after_superstep checkpoint/);
      assert.match(resumed.stdout, /status:\s+succeeded/);

      const records = logOf(runId);
      assert.equal(pids(runId).size, 2);
      assert.ok(records.some((record) => record.event === "process.started" && record.mode === "resumed" && record.pid !== crashPid));
      const counts = stageCounts(records);
      STAGES.forEach((name, position) => {
        const expected =
          position < index
            ? { started: 1, completed: 1 } // finished before the crash: must not run again
            : position === index
              ? { started: 2, completed: 1 } // interrupted: runs again exactly once more
              : { started: 1, completed: 1 }; // never reached before the crash
        assert.deepEqual(counts[name], expected, name);
      });
      assert.equal(checkpointPhase(runId), "finished");
      assert.match(readFileSync(runPath(runId, "morning-report.md"), "utf8"), /1 resumed from a checkpoint/);
    });
  }

  it("resumes after an external SIGKILL of a hung process, then stays idempotent", { timeout: 60_000 }, async () => {
    const runId = freshRun("sigkill");
    const hung = startCli([...base(runId), "--hang-during", "plan_repair"]);
    const marker = await waitForLog(runId, (record) => record.event === "interrupt.hang");
    assert.equal(hung.child.pid, marker.pid);
    hung.child.kill("SIGKILL");
    const killed = await hung.done;
    assert.notEqual(killed.code, 0);

    assert.equal(checkpointPhase(runId), "after_superstep");
    const saved = JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8")).checkpoint;
    assert.deepEqual(saved.nextNodeIds, ["plan_repair"]);
    assert.deepEqual(saved.completedNodeIds, ["input", "load_failure", "classify_failure"]);

    const resumed = await runCli(base(runId));
    assert.equal(resumed.code, 0, resumed.stderr);
    const afterResume = stageCounts(logOf(runId));
    assert.deepEqual(afterResume.load_failure, { started: 1, completed: 1 });
    assert.deepEqual(afterResume.classify_failure, { started: 1, completed: 1 });
    assert.deepEqual(afterResume.plan_repair, { started: 2, completed: 1 });

    const startsBefore = logOf(runId).filter((record) => record.event === "stage.started").length;
    const again = await runCli(base(runId));
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /already complete/);
    assert.equal(logOf(runId).filter((record) => record.event === "stage.started").length, startsBefore);
  });

  it("recovers from a second crash during the resume", { timeout: 60_000 }, async () => {
    const runId = freshRun("double");
    await runCli([...base(runId), "--crash-during", "plan_repair"]);
    const secondCrash = await runCli([...base(runId), "--crash-during", "verify_plan"]);
    assert.notEqual(secondCrash.code, 0);
    assert.equal(checkpointPhase(runId), "after_superstep");

    const finished = await runCli(base(runId));
    assert.equal(finished.code, 0, finished.stderr);
    const counts = stageCounts(logOf(runId));
    assert.deepEqual(counts.load_failure, { started: 1, completed: 1 });
    assert.deepEqual(counts.classify_failure, { started: 1, completed: 1 });
    assert.deepEqual(counts.plan_repair, { started: 2, completed: 1 });
    assert.deepEqual(counts.verify_plan, { started: 2, completed: 1 });
    assert.deepEqual(counts.write_morning_report, { started: 1, completed: 1 });
    assert.equal(pids(runId).size, 3);
  });

  it("exits with a usage error for an unknown stage name", async () => {
    const result = await runCli(["--crash-during", "not_a_stage"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /must be one of/);
  });
});
