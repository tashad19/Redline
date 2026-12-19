import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { CheckpointError } from "../src/engine/errors.ts";
import { runDirectory, runOrResume } from "../src/engine/run.ts";
import { STAGES } from "../src/engine/types.ts";
import { checkpointPhase, cleanupRun, logOf, newRunId, runPath, runsDir, sampleFixture, stageCounts } from "./helpers.ts";

const created: string[] = [];
function freshRun(label: string): string {
  const runId = newRunId(label);
  created.push(runId);
  return runId;
}
after(() => created.forEach(cleanupRun));

const options = (runId: string, extra: Partial<Parameters<typeof runOrResume>[0]> = {}) => ({
  runId,
  runsDir,
  fixturePath: sampleFixture,
  ...extra
});

describe("workflow progression", () => {
  it("runs the five stages in order, once each, and checkpoints after every one", async () => {
    const runId = freshRun("progress");
    const result = await runOrResume(options(runId));

    assert.equal(result.status, "succeeded");
    assert.equal(result.mode, "fresh");
    assert.equal(result.report?.outcome, "fix_plan_verified");

    const records = logOf(runId);
    const order = records.filter((record) => record.event === "stage.started").map((record) => record.stage);
    assert.deepEqual(order, [...STAGES]);
    for (const [stage, count] of Object.entries(stageCounts(records))) {
      assert.deepEqual(count, { started: 1, completed: 1 }, stage);
    }

    const history = readFileSync(runPath(runId, "checkpoints.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(
      history.filter((entry) => entry.phase === "after_superstep").map((entry) => entry.next[0]),
      ["load_failure", "classify_failure", "plan_repair", "verify_plan", "write_morning_report", "final", undefined]
    );
    assert.equal(checkpointPhase(runId), "finished");
    assert.ok(existsSync(runPath(runId, "morning-report.md")));
    assert.ok(existsSync(runPath(runId, "morning-report.json")));
  });

  it("does nothing when the run is already complete", async () => {
    const runId = freshRun("complete");
    await runOrResume(options(runId));
    const before = logOf(runId).filter((record) => record.event === "stage.started").length;

    const again = await runOrResume(options(runId));
    assert.equal(again.mode, "already-complete");
    assert.equal(again.report?.outcome, "fix_plan_verified");
    assert.equal(logOf(runId).filter((record) => record.event === "stage.started").length, before);
  });

  it("reports an infrastructure failure without proposing a code change", async () => {
    const runId = freshRun("infra");
    const dir = mkdtempSync(join(tmpdir(), "redline-infra-"));
    after(() => rmSync(dir, { recursive: true, force: true }));
    const fixture = JSON.parse(readFileSync(sampleFixture, "utf8"));
    fixture.failedJob.log = ["Error: The runner has received a shutdown signal.", "##[error]Process completed with exit code 143."];
    const fixturePath = join(dir, "infra.json");
    writeFileSync(fixturePath, JSON.stringify(fixture));

    const result = await runOrResume(options(runId, { fixturePath }));
    assert.equal(result.report?.outcome, "no_code_change");
    assert.match(result.report?.markdown ?? "", /infrastructure/);
  });
});

describe("failure handling", () => {
  it("leaves a failed checkpoint and reruns only the failed stage on the next call", async () => {
    const runId = freshRun("failure");
    const failed = await runOrResume(options(runId, { hooks: { failDuring: { stage: "verify_plan", remaining: 1 } } }));

    assert.equal(failed.status, "failed");
    assert.ok(failed.error);
    assert.equal(checkpointPhase(runId), "failed");
    const failure = logOf(runId).find((record) => record.event === "stage.failed");
    assert.equal(failure?.stage, "verify_plan");
    assert.equal(failure?.code, "INJECTED_FAILURE");
    assert.equal(existsSync(runPath(runId, "morning-report.md")), false);

    const recovered = await runOrResume(options(runId));
    assert.equal(recovered.mode, "resumed");
    assert.equal(recovered.status, "succeeded");

    const counts = stageCounts(logOf(runId));
    assert.deepEqual(counts.load_failure, { started: 1, completed: 1 });
    assert.deepEqual(counts.classify_failure, { started: 1, completed: 1 });
    assert.deepEqual(counts.plan_repair, { started: 1, completed: 1 });
    assert.deepEqual(counts.verify_plan, { started: 2, completed: 1 });
    assert.deepEqual(counts.write_morning_report, { started: 1, completed: 1 });
    assert.deepEqual(recovered.report?.history.reexecutedStages, ["verify_plan"]);
  });

  it("retries a failing load once, fails with a clear code, and succeeds after the fixture is repaired", async () => {
    const runId = freshRun("fixture");
    const dir = mkdtempSync(join(tmpdir(), "redline-missing-"));
    after(() => rmSync(dir, { recursive: true, force: true }));
    const fixturePath = join(dir, "later.json");

    const failed = await runOrResume(options(runId, { fixturePath }));
    assert.equal(failed.status, "failed");
    const failures = logOf(runId).filter((record) => record.event === "stage.failed");
    assert.equal(failures.length, 2, "Omega retried the stage once");
    assert.ok(failures.every((record) => record.code === "FIXTURE_NOT_FOUND"));

    copyFileSync(sampleFixture, fixturePath);
    const recovered = await runOrResume(options(runId, { fixturePath }));
    assert.equal(recovered.status, "succeeded");
    assert.equal(recovered.mode, "resumed");
  });

  it("refuses to guess when the checkpoint is corrupt, and runs nothing", async () => {
    const runId = freshRun("corrupt");
    await runOrResume(options(runId, { hooks: { failDuring: { stage: "classify_failure", remaining: 1 } } }));
    writeFileSync(runPath(runId, "checkpoint.json"), "{ truncated");
    const before = logOf(runId).filter((record) => record.event === "stage.started").length;

    await assert.rejects(runOrResume(options(runId)), (error: unknown) => error instanceof CheckpointError && error.code === "CHECKPOINT_CORRUPT");
    assert.equal(logOf(runId).filter((record) => record.event === "stage.started").length, before);
  });

  it("rejects run ids that could escape the runs directory", () => {
    for (const bad of ["../evil", "a/b", "", ".hidden", "x".repeat(65)]) {
      assert.throws(() => runDirectory(runsDir, bad), (error: unknown) => error instanceof CheckpointError && error.code === "INVALID_RUN_ID");
    }
  });
});
