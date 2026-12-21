import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import { STAGES } from "../src/engine/types.ts";
import { checkpointPhase, cleanupRun, countEvents, logOf, newRunId, runCli, runPath, runsDir, startCli, stageCounts, waitForLog } from "./helpers.ts";
import { cleanupScripts, diagnosis, sampleScript, writeScript } from "./investigator-helpers.ts";

// These tests terminate and restart real operating-system processes. State survives only through files in runs/.
// Every child process replays recorded investigator replies from a model script: no network and no API key is involved.
// Each new process starts its script from the first turn.

const created: string[] = [];
function freshRun(label: string): string {
  const runId = newRunId(label);
  created.push(runId);
  return runId;
}
after(() => {
  created.forEach(cleanupRun);
  cleanupScripts();
});

const base = (runId: string, script = sampleScript) => ["--run-id", runId, "--runs-dir", runsDir, "--model-script", script];
const pids = (runId: string) => new Set(logOf(runId).map((record) => record.pid));
const modelResponses = (runId: string): number => countEvents(runId, "investigator.model_response");

describe("crash recovery with real process termination", { concurrency: 4 }, () => {
  for (const [index, stage] of STAGES.entries()) {
    it(`resumes after the process kills itself at the start of ${stage}`, { timeout: 90_000 }, async () => {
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
      // The crash came before any model call or after the checkpointed one: the investigator is paid for exactly once.
      assert.equal(modelResponses(runId), 1, "the model must be called exactly once in total");
      assert.equal(checkpointPhase(runId), "finished");
      assert.match(readFileSync(runPath(runId, "morning-report.md"), "utf8"), /1 resumed from a checkpoint/);
    });
  }

  it("does not ask the model again when the process dies after the investigator was checkpointed", { timeout: 90_000 }, async () => {
    const runId = freshRun("after-agent");
    const crashed = await runCli([...base(runId), "--crash-during", "plan_repair"]);
    assert.notEqual(crashed.code, 0);
    assert.equal(modelResponses(runId), 1);
    const saved = JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8")).checkpoint;
    assert.deepEqual(saved.completedNodeIds, ["input", "load_failure", "investigate_failure", "localize_failure", "gather_sonar_intelligence"]);
    assert.deepEqual(saved.nextNodeIds, ["plan_repair"]);

    // A script that would fail loudly if the model were asked again: the resume must not touch it.
    const trap = writeScript([{ error: "the investigator must not run again after its checkpoint" }]);
    const resumed = await runCli(base(runId, trap));
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(countEvents(runId, "investigator.model_failure"), 0);
    assert.equal(modelResponses(runId), 1);
    assert.deepEqual(stageCounts(logOf(runId)).investigate_failure, { started: 1, completed: 1 });
  });

  it("re-asks the model when the process dies after its reply but before the checkpoint, and says so in the report", { timeout: 90_000 }, async () => {
    const runId = freshRun("lost-reply");
    const crashed = await runCli([...base(runId), "--crash-after", "investigate_failure"]);
    assert.notEqual(crashed.code, 0);
    const afterCrash = logOf(runId);
    assert.ok(afterCrash.some((record) => record.event === "investigator.completed"), "the investigation finished in memory");
    assert.ok(afterCrash.some((record) => record.event === "interrupt.kill" && record.point === "end"));
    assert.equal(afterCrash.some((record) => record.event === "stage.completed" && record.stage === "investigate_failure"), false);
    const saved = JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8")).checkpoint;
    assert.deepEqual(saved.nextNodeIds, ["investigate_failure"], "the lost reply was never checkpointed");
    assert.equal(modelResponses(runId), 1);

    const resumed = await runCli(base(runId));
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(modelResponses(runId), 2, "the lost reply is paid for again, exactly once");
    assert.deepEqual(stageCounts(logOf(runId)).investigate_failure, { started: 2, completed: 1 });
    assert.deepEqual(stageCounts(logOf(runId)).load_failure, { started: 1, completed: 1 });
    const report = readFileSync(runPath(runId, "morning-report.md"), "utf8");
    assert.match(report, /Investigator model calls across all processes: 2/);
    assert.match(report, /re-executed after an interruption or failure: investigate_failure/);
  });

  it("recovers from a kill while the model call is in flight, even with a different script on restart", { timeout: 90_000 }, async () => {
    const runId = freshRun("kill-in-flight");
    const hangScript = writeScript([{ hang: true }]);
    const hung = startCli(base(runId, hangScript));
    const started = await waitForLog(runId, (record) => record.event === "investigator.started");
    assert.equal(hung.child.pid, started.pid);
    hung.child.kill("SIGKILL");
    const killed = await hung.done;
    assert.notEqual(killed.code, 0);
    assert.equal(modelResponses(runId), 0, "the call never returned");

    const saved = JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8")).checkpoint;
    assert.deepEqual(saved.completedNodeIds, ["input", "load_failure"]);
    assert.deepEqual(saved.nextNodeIds, ["investigate_failure"]);

    const resumed = await runCli(base(runId));
    assert.equal(resumed.code, 0, resumed.stderr);
    const counts = stageCounts(logOf(runId));
    assert.deepEqual(counts.load_failure, { started: 1, completed: 1 });
    assert.deepEqual(counts.investigate_failure, { started: 2, completed: 1 });
    assert.equal(modelResponses(runId), 1);

    const startsBefore = countEvents(runId, "stage.started");
    const again = await runCli(base(runId, writeScript([{ error: "must not be called" }])));
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /already complete/);
    assert.equal(countEvents(runId, "stage.started"), startsBefore);
  });

  it("recovers from two crashes, one of which loses the model reply", { timeout: 120_000 }, async () => {
    const runId = freshRun("double");
    await runCli([...base(runId), "--crash-after", "investigate_failure"]);
    const secondCrash = await runCli([...base(runId), "--crash-during", "verify_plan"]);
    assert.notEqual(secondCrash.code, 0);
    assert.equal(checkpointPhase(runId), "after_superstep");

    const finished = await runCli(base(runId));
    assert.equal(finished.code, 0, finished.stderr);
    const counts = stageCounts(logOf(runId));
    assert.deepEqual(counts.load_failure, { started: 1, completed: 1 });
    assert.deepEqual(counts.investigate_failure, { started: 2, completed: 1 });
    assert.deepEqual(counts.plan_repair, { started: 1, completed: 1 });
    assert.deepEqual(counts.verify_plan, { started: 2, completed: 1 });
    assert.deepEqual(counts.write_morning_report, { started: 1, completed: 1 });
    assert.equal(modelResponses(runId), 2, "one lost reply, one checkpointed reply, nothing after");
    assert.equal(pids(runId).size, 3);
  });

  it("writes the report once, even when the process dies right after writing it", { timeout: 90_000 }, async () => {
    const runId = freshRun("after-report");
    const crashed = await runCli([...base(runId), "--crash-after", "write_morning_report"]);
    assert.notEqual(crashed.code, 0);
    assert.ok(existsSync(runPath(runId, "morning-report.md")), "the report was written before the kill");

    const resumed = await runCli(base(runId));
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(modelResponses(runId), 1);
    assert.match(readFileSync(runPath(runId, "morning-report.md"), "utf8"), /# Redline Morning Report/);
    assert.equal(checkpointPhase(runId), "finished");
  });
});

describe("investigator failures through the CLI", { concurrency: 4 }, () => {
  it("times out a hung model call, retries, and succeeds", { timeout: 90_000 }, async () => {
    const runId = freshRun("cli-timeout");
    const script = writeScript([{ hang: true }, { json: diagnosis() }]);
    const result = await runCli([...base(runId, script), "--investigator-timeout-ms", "400"]);

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Investigator started \(attempt deadline[\s\S]*Sending model request\.\.\.[\s\S]*Investigator attempt timed out\.[\s\S]*Sending model request\.\.\.[\s\S]*Model response received; validating\./);
    assert.doesNotMatch(result.stdout, /src\/cart\/total\.ts/);
    const failure = logOf(runId).find((record) => record.event === "stage.failed");
    assert.equal(failure?.code, "INVESTIGATOR_TIMEOUT");
    assert.equal(countEvents(runId, "workflow.step.retrying"), 1);
    assert.equal(modelResponses(runId), 1);
  });

  it("exits 3 when the provider keeps failing, and a later run resumes at the investigator only", { timeout: 90_000 }, async () => {
    const runId = freshRun("cli-provider");
    const failing = writeScript([{ error: "503 upstream" }, { error: "503 upstream" }, { error: "503 upstream" }]);
    const failed = await runCli(base(runId, failing));

    assert.equal(failed.code, 3);
    assert.match(failed.stderr, /INVESTIGATOR_PROVIDER_ERROR/);
    assert.match(failed.stderr, /Re-run with --run-id/);
    assert.equal(countEvents(runId, "investigator.model_failure"), 2, "one attempt and one retry");
    assert.equal(countEvents(runId, "investigator.attempt_failed"), 2);
    assert.equal(checkpointPhase(runId), "failed");
    assert.equal(existsSync(runPath(runId, "morning-report.md")), false);

    const recovered = await runCli(base(runId));
    assert.equal(recovered.code, 0, recovered.stderr);
    assert.match(recovered.stdout, /resumed from failed checkpoint/);
    const counts = stageCounts(logOf(runId));
    assert.deepEqual(counts.load_failure, { started: 1, completed: 1 });
    assert.deepEqual(counts.investigate_failure, { started: 3, completed: 1 });
    assert.equal(modelResponses(runId), 1);
  });
});

describe("command-line errors", () => {
  it("exits 2 and creates no run when no investigator model is configured", { timeout: 60_000 }, async () => {
    const runId = freshRun("cli-no-model");
    const result = await runCli(["--run-id", runId, "--runs-dir", runsDir]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /no investigator model is configured/);
    assert.equal(existsSync(runPath(runId)), false);
  });

  it("exits 2 for an unknown stage, conflicting interruption flags and a bad model id", { timeout: 60_000 }, async () => {
    const unknown = await runCli(["--crash-during", "not_a_stage"]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /must be one of/);

    const old = await runCli(["--crash-after", "classify_failure"]);
    assert.equal(old.code, 2, "the old stage name no longer exists");

    const both = await runCli(["--crash-during", "plan_repair", "--crash-after", "plan_repair"]);
    assert.equal(both.code, 2);
    assert.match(both.stderr, /use only one of/);

    const bad = await runCli(["--model", "gpt-4o-mini"]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /expected <vendor>:<model>/);
  });
});
