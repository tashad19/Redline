import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentWorkflowRunStatus, AgentWorkflowStreamEvent } from "@future-agi/omega-core";
import { loadCheckpoint, saveCheckpoint } from "./checkpoint-store.ts";
import { CheckpointError, describeError } from "./errors.ts";
import { ExecutionLog } from "./log.ts";
import type { InvestigatorSettings } from "./investigator/model.ts";
import type { MorningReport } from "./types.ts";
import { buildWorkflow, createRunner, type EngineContext, type StageHooks } from "./workflow.ts";

export type RunOptions = {
  runId: string;
  runsDir: string;
  fixturePath: string;
  /** The Failure Investigator's model and limits. Required: there is no default model. */
  investigator: InvestigatorSettings;
  hooks?: StageHooks;
  now?: () => Date;
};

export type RunMode = "fresh" | "resumed" | "already-complete";

export type RunResult = {
  runId: string;
  runDir: string;
  mode: RunMode;
  status: AgentWorkflowRunStatus;
  report: MorningReport | null;
  error: string | null;
  resumedFrom: { phase: string; superstep: number; completed: string[]; next: string[] } | null;
};

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function runDirectory(runsDir: string, runId: string): string {
  if (!RUN_ID.test(runId) || runId.includes("..")) {
    throw new CheckpointError("INVALID_RUN_ID", `run id "${runId}" must be 1-64 letters, digits, ".", "_" or "-", starting with a letter or digit`);
  }
  return join(resolve(runsDir), runId);
}

/**
 * Starts the run when it has no checkpoint, resumes it from its last checkpoint otherwise, and does nothing when it already finished.
 * Calling it again after any crash is the recovery procedure.
 */
export async function runOrResume(options: RunOptions): Promise<RunResult> {
  const { runId } = options;
  const runDir = runDirectory(options.runsDir, runId);
  mkdirSync(runDir, { recursive: true });
  const log = new ExecutionLog(join(runDir, "execution.log.jsonl"), runId);
  const saved = loadCheckpoint(runDir, runId);

  if (saved?.checkpoint.phase === "finished") {
    log.write("process.started", { mode: "already-complete" });
    const reportPath = join(runDir, "morning-report.json");
    if (!existsSync(reportPath)) {
      throw new CheckpointError("CHECKPOINT_CORRUPT", `run "${runId}" has a finished checkpoint but ${reportPath} is missing`);
    }
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as MorningReport;
    log.write("process.finished", { mode: "already-complete", status: "succeeded" });
    return { runId, runDir, mode: "already-complete", status: "succeeded", report, error: null, resumedFrom: null };
  }

  const mode: RunMode = saved === undefined ? "fresh" : "resumed";
  const resumedFrom =
    saved === undefined
      ? null
      : {
          phase: saved.checkpoint.phase,
          superstep: saved.checkpoint.superstep,
          completed: [...saved.checkpoint.completedNodeIds],
          next: [...saved.checkpoint.nextNodeIds]
        };
  log.write("process.started", {
    mode,
    resumedFrom,
    investigator: { provider: options.investigator.model.label, kind: options.investigator.model.kind }
  });

  const context: EngineContext = {
    runId,
    runDir,
    log,
    investigator: options.investigator,
    ...(options.hooks ? { hooks: options.hooks } : {}),
    ...(options.now ? { now: options.now } : {})
  };
  const onEvent = (event: AgentWorkflowStreamEvent): void => {
    // Persist first: Omega awaits this handler, so the checkpoint is durable before the next stage starts.
    saveCheckpoint(runDir, runId, event);
    log.write(event.kind, {
      nodeId: event.nodeId ?? null,
      superstep: event.superstep ?? null,
      attempt: event.attempt ?? null,
      checkpointPhase: event.checkpoint?.phase ?? null,
      error: event.error ?? null
    });
  };

  const workflow = buildWorkflow();
  const runner = createRunner(context, onEvent);
  try {
    const run =
      saved === undefined
        ? await runner.run(workflow, { input: { runId, fixturePath: resolve(options.fixturePath) } })
        : await runner.resume(
            workflow,
            { input: saved.checkpoint.state.input as never },
            { checkpoint: saved.checkpoint, runId: saved.workflowRunId }
          );

    const failedStep = [...run.steps].reverse().find((step) => step.status === "failed");
    const error = run.status === "succeeded" ? null : (failedStep?.error ?? run.statusReason ?? `workflow ended ${run.status}`);
    const report = run.status === "succeeded" ? (run.output as unknown as MorningReport) : null;
    log.write("process.finished", { mode, status: run.status, error });
    return { runId, runDir, mode, status: run.status, report, error, resumedFrom };
  } catch (error) {
    const { message, code } = describeError(error);
    log.write("process.error", { mode, code, message });
    throw error;
  }
}
