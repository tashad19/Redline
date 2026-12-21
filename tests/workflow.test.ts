import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { CheckpointError } from "../src/engine/errors.ts";
import { runDirectory, runOrResume } from "../src/engine/run.ts";
import { STAGES } from "../src/engine/types.ts";
import { checkpointPhase, cleanupRun, countEvents, logOf, newRunId, runPath, runsDir, sampleFixture, stageCounts } from "./helpers.ts";
import { forbiddenModel, reply, settingsFor } from "./investigator-helpers.ts";

const created: string[] = [];
function freshRun(label: string): string {
  const runId = newRunId(label);
  created.push(runId);
  return runId;
}
after(() => created.forEach(cleanupRun));

type Settings = ReturnType<typeof settingsFor>["settings"];
const options = (runId: string, investigator: Settings, extra: Partial<Parameters<typeof runOrResume>[0]> = {}) => ({
  runId,
  runsDir,
  fixturePath: sampleFixture,
  investigator,
  ...extra
});

function readCheckpoint(runId: string): { checkpoint: { phase: string; state: { nodes: Record<string, unknown> } } } {
  return JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8"));
}

describe("workflow progression", () => {
  it("runs the seven stages in order, once each, calling the investigator once", async () => {
    const runId = freshRun("progress");
    const { settings, model } = settingsFor([reply()]);
    const result = await runOrResume(options(runId, settings));

    assert.equal(result.status, "succeeded");
    assert.equal(result.mode, "fresh");
    assert.equal(result.report?.outcome, "fix_plan_verified");
    assert.equal(model.calls, 1);

    const records = logOf(runId);
    const order = records.filter((record) => record.event === "stage.started").map((record) => record.stage);
    assert.deepEqual(order, [...STAGES]);
    for (const [stage, count] of Object.entries(stageCounts(records))) {
      assert.deepEqual(count, { started: 1, completed: 1 }, stage);
    }
    assert.equal(countEvents(runId, "investigator.model_response"), 1);
    assert.equal(countEvents(runId, "investigator.completed"), 1);

    const history = readFileSync(runPath(runId, "checkpoints.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(
      history.filter((entry) => entry.phase === "after_superstep").map((entry) => entry.next[0]),
      ["load_failure", "investigate_failure", "localize_failure", "gather_sonar_intelligence", "plan_repair", "verify_plan", "write_morning_report", "final", undefined]
    );
    assert.equal(checkpointPhase(runId), "finished");
    assert.ok(existsSync(runPath(runId, "morning-report.md")));
    assert.match(readFileSync(runPath(runId, "morning-report.md"), "utf8"), /Failure Investigator \(Omega agent, read-only\)/);
  });

  it("does not call the model again when the run is already complete", async () => {
    const runId = freshRun("complete");
    await runOrResume(options(runId, settingsFor([reply()]).settings));
    const before = countEvents(runId, "stage.started");

    const guard = forbiddenModel();
    const again = await runOrResume(options(runId, guard.settings));
    assert.equal(again.mode, "already-complete");
    assert.equal(again.report?.outcome, "fix_plan_verified");
    assert.equal(countEvents(runId, "stage.started"), before);
    assert.equal(guard.model.calls, 0);
  });

  it("reports an infrastructure failure without proposing a code change", async () => {
    const runId = freshRun("infra");
    const dir = mkdtempSync(join(tmpdir(), "redline-infra-"));
    after(() => rmSync(dir, { recursive: true, force: true }));
    const fixture = JSON.parse(readFileSync(sampleFixture, "utf8"));
    fixture.failedJob.log = ["Error: The runner has received a shutdown signal.", "##[error]Process completed with exit code 143."];
    const fixturePath = join(dir, "infra.json");
    writeFileSync(fixturePath, JSON.stringify(fixture));

    const infra = reply({
      category: "infrastructure",
      confidence: 0.9,
      rootCause: "The CI runner was shut down by the platform; the code is not at fault.",
      evidence: [{ line: 1, quote: "The runner has received a shutdown signal." }],
      suspectedFiles: [],
      recommendedAction: { type: "report_infrastructure", detail: "Re-run when the platform recovers." },
      repairRisk: "low"
    });
    const result = await runOrResume(options(runId, settingsFor([infra]).settings, { fixturePath }));
    assert.equal(result.report?.outcome, "no_code_change");
    assert.match(result.report?.markdown ?? "", /Make no code change/);
  });

  it("escalates and reports uncertainty when the investigator cannot tell", async () => {
    const runId = freshRun("unknown");
    const unknown = reply({
      category: "unknown",
      confidence: 0.2,
      rootCause: "The log does not contain enough information to identify a cause.",
      evidence: [],
      suspectedFiles: [],
      recommendedAction: { type: "gather_more_information", detail: "Fetch the full job log." },
      repairRisk: "unknown",
      humanReviewRequired: true
    });
    const result = await runOrResume(options(runId, settingsFor([unknown]).settings));
    assert.equal(result.status, "succeeded");
    assert.equal(result.report?.outcome, "escalated");
    assert.equal(result.report?.counts.escalated, 1);
  });
});

describe("the investigator stage under failure", () => {
  it("retries a provider error inside the stage and then succeeds", async () => {
    const runId = freshRun("provider-retry");
    const { settings, model } = settingsFor([new Error("503 service unavailable"), reply()]);
    const result = await runOrResume(options(runId, settings));

    assert.equal(result.status, "succeeded");
    assert.equal(model.calls, 2);
    const failure = logOf(runId).find((record) => record.event === "stage.failed");
    assert.equal(failure?.stage, "investigate_failure");
    assert.equal(failure?.code, "INVESTIGATOR_PROVIDER_ERROR");
    assert.equal(countEvents(runId, "workflow.step.retrying"), 1);
    assert.deepEqual(stageCounts(logOf(runId)).investigate_failure, { started: 2, completed: 1 });
    assert.deepEqual(stageCounts(logOf(runId)).load_failure, { started: 1, completed: 1 });
    assert.equal(result.report?.history.investigatorModelCalls, 2);
  });

  it("retries a request that times out", async () => {
    const runId = freshRun("timeout-retry");
    const { settings } = settingsFor([() => new Promise<never>(() => undefined), reply()], { timeoutMs: 200 });
    const result = await runOrResume(options(runId, settings));

    assert.equal(result.status, "succeeded");
    const failure = logOf(runId).find((record) => record.event === "stage.failed");
    assert.equal(failure?.code, "INVESTIGATOR_TIMEOUT");
  });

  it("gives up after two attempts, leaves a failed checkpoint and no diagnosis, then re-asks only the investigator on resume", async () => {
    const runId = freshRun("exhausted");
    const failing = settingsFor([new Error("e1"), new Error("e2")]);
    const failed = await runOrResume(options(runId, failing.settings));

    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /INVESTIGATOR_PROVIDER_ERROR/);
    assert.equal(failing.model.calls, 2, "one attempt and one retry: the layers of retries are deliberately few");
    assert.equal(countEvents(runId, "workflow.step.retrying"), 1);
    assert.equal(checkpointPhase(runId), "failed");
    assert.equal(existsSync(runPath(runId, "morning-report.md")), false);
    // Nothing downstream ran, and no diagnosis was ever stored.
    const counts = stageCounts(logOf(runId));
    assert.equal(counts.plan_repair?.started, 0);
    assert.equal("investigate_failure" in readCheckpoint(runId).checkpoint.state.nodes, false);

    const healthy = settingsFor([reply()]);
    const recovered = await runOrResume(options(runId, healthy.settings));
    assert.equal(recovered.mode, "resumed");
    assert.equal(recovered.status, "succeeded");
    assert.equal(healthy.model.calls, 1);
    const after = stageCounts(logOf(runId));
    assert.deepEqual(after.load_failure, { started: 1, completed: 1 });
    assert.deepEqual(after.investigate_failure, { started: 3, completed: 1 });
    assert.deepEqual(recovered.report?.history.reexecutedStages, ["investigate_failure"]);
    assert.equal(recovered.report?.history.investigatorModelCalls, 3);
    assert.equal(recovered.report?.history.investigator?.workflowAttempts, 3);
    assert.equal(recovered.report?.history.investigator?.failedAttempts, 2);
  });

  it("does not retry a missing model key", async () => {
    const runId = freshRun("no-key");
    const { settings, model } = settingsFor([new Error("No API key for openai. Set OPENAI_API_KEY and run again."), reply()]);
    const result = await runOrResume(options(runId, settings));

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /INVESTIGATOR_NOT_CONFIGURED/);
    assert.equal(model.calls, 1);
    assert.equal(countEvents(runId, "workflow.step.retrying"), 0);
    assert.deepEqual(stageCounts(logOf(runId)).investigate_failure, { started: 1, completed: 0 });
  });

  it("never fabricates a diagnosis from malformed output, and does not re-ask blindly", async () => {
    const runId = freshRun("malformed");
    // Omega's own repair turn (which sends the validation error back to the model) is the one targeted second chance:
    // one reply plus one repair turn. The workflow does not ask the same question a third time.
    const { settings, model } = settingsFor(Array.from({ length: 6 }, () => "I believe it is a type error."));
    const result = await runOrResume(options(runId, settings));

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /INVESTIGATOR_MALFORMED_OUTPUT/);
    assert.equal(model.calls, 2);
    assert.equal(countEvents(runId, "workflow.step.retrying"), 0);
    assert.equal(stageCounts(logOf(runId)).plan_repair?.started, 0);
    assert.equal(existsSync(runPath(runId, "morning-report.md")), false);
  });

  it("never accepts a diagnosis whose evidence is not in the log, and does not retry it", async () => {
    const runId = freshRun("fabricated");
    const fabricated = reply({ evidence: [{ line: 4, quote: "error TS9999: an error that is not in the log" }] });
    const { settings, model } = settingsFor([fabricated, fabricated, fabricated]);
    const result = await runOrResume(options(runId, settings));

    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /INVESTIGATOR_INVALID_EVIDENCE/);
    assert.equal(model.calls, 1, "the same prompt would invite the same invention");
    assert.equal(countEvents(runId, "workflow.step.retrying"), 0);
    assert.equal("investigate_failure" in readCheckpoint(runId).checkpoint.state.nodes, false);
  });

  it("does not run the investigator when the fixture cannot be loaded", async () => {
    const runId = freshRun("fixture");
    const dir = mkdtempSync(join(tmpdir(), "redline-missing-"));
    after(() => rmSync(dir, { recursive: true, force: true }));
    const fixturePath = join(dir, "later.json");
    const first = settingsFor([reply()]);

    const failed = await runOrResume(options(runId, first.settings, { fixturePath }));
    assert.equal(failed.status, "failed");
    assert.equal(first.model.calls, 0);
    const failures = logOf(runId).filter((record) => record.event === "stage.failed");
    assert.equal(failures.length, 2, "Omega retried the load once");
    assert.ok(failures.every((record) => record.code === "FIXTURE_NOT_FOUND"));

    copyFileSync(sampleFixture, fixturePath);
    const recovered = await runOrResume(options(runId, first.settings, { fixturePath }));
    assert.equal(recovered.status, "succeeded");
    assert.equal(first.model.calls, 1);
  });
});

describe("checkpointing after the agent stage", () => {
  it("saves the validated diagnosis in the checkpoint, and a resume does not call the model again", async () => {
    const runId = freshRun("checkpointed");
    const first = settingsFor([reply()]);
    const stopped = await runOrResume(options(runId, first.settings, { hooks: { failDuring: { stage: "plan_repair", remaining: 1 } } }));

    assert.equal(stopped.status, "failed");
    assert.equal(first.model.calls, 1);
    const saved = readCheckpoint(runId).checkpoint;
    assert.equal(saved.phase, "failed");
    const stored = JSON.stringify(saved.state.nodes.investigate_failure);
    assert.match(stored, /type_check/);
    assert.match(stored, /failure-investigator/);
    assert.match(stored, /error TS2345/);

    const guard = forbiddenModel();
    const recovered = await runOrResume(options(runId, guard.settings));
    assert.equal(recovered.mode, "resumed");
    assert.equal(recovered.status, "succeeded");
    assert.equal(guard.model.calls, 0, "the investigation was checkpointed, so it must not be asked for again");
    const counts = stageCounts(logOf(runId));
    assert.deepEqual(counts.investigate_failure, { started: 1, completed: 1 });
    assert.deepEqual(counts.plan_repair, { started: 2, completed: 1 });
    assert.equal(recovered.report?.history.investigatorModelCalls, 1);
    assert.equal(recovered.report?.outcome, "fix_plan_verified");
  });

  it("refuses to guess when the checkpoint is corrupt, and runs nothing", async () => {
    const runId = freshRun("corrupt");
    await runOrResume(options(runId, settingsFor([reply()]).settings, { hooks: { failDuring: { stage: "verify_plan", remaining: 1 } } }));
    writeFileSync(runPath(runId, "checkpoint.json"), "{ truncated");
    const guard = forbiddenModel();

    await assert.rejects(runOrResume(options(runId, guard.settings)), (error: unknown) => error instanceof CheckpointError && error.code === "CHECKPOINT_CORRUPT");
    assert.equal(guard.model.calls, 0);
  });

  it("rejects run ids that could escape the runs directory", () => {
    for (const bad of ["../evil", "a/b", "", ".hidden", "x".repeat(65)]) {
      assert.throws(() => runDirectory(runsDir, bad), (error: unknown) => error instanceof CheckpointError && error.code === "INVALID_RUN_ID");
    }
  });
});
