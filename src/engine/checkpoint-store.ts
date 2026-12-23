import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from "@future-agi/omega-core";
import { CheckpointError } from "./errors.ts";
import { writeFileAtomic } from "./fs-util.ts";
import { pathWithin } from "./safe-path.ts";

export type SavedCheckpoint = {
  runId: string;
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
};

const PHASES = ["after_superstep", "waiting", "failed", "finished"];

export function checkpointPath(runDir: string): string {
  return pathWithin(runDir, join(runDir, "checkpoint.json"));
}

/**
 * Persists a `workflow.checkpointed` event. Omega awaits the event handler before starting the next superstep,
 * so a checkpoint is on disk before the following stage begins.
 */
export function saveCheckpoint(runDir: string, runId: string, event: AgentWorkflowStreamEvent): void {
  if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) return;
  const saved: SavedCheckpoint = { runId, workflowRunId: event.workflowRunId, checkpoint: event.checkpoint };
  writeFileAtomic(checkpointPath(runDir), JSON.stringify(saved));
  appendFileSync(
    join(runDir, "checkpoints.jsonl"),
    `${JSON.stringify({
      ts: new Date().toISOString(),
      phase: event.checkpoint.phase,
      superstep: event.checkpoint.superstep,
      completed: event.checkpoint.completedNodeIds,
      next: event.checkpoint.nextNodeIds
    })}\n`
  );
}

/** Returns the latest saved checkpoint, `undefined` when the run never checkpointed, and throws when the file cannot be trusted. */
export function loadCheckpoint(runDir: string, runId: string): SavedCheckpoint | undefined {
  const path = checkpointPath(runDir);
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new CheckpointError("CHECKPOINT_CORRUPT", `${path} is not valid JSON (${(error as Error).message}); refusing to restart the run automatically`);
  }
  const saved = parsed as Partial<SavedCheckpoint> | null;
  const checkpoint = saved?.checkpoint;
  const state = checkpoint?.state as { input?: unknown } | undefined;
  if (
    saved === null ||
    typeof saved !== "object" ||
    typeof saved.workflowRunId !== "string" ||
    checkpoint === undefined ||
    typeof checkpoint.id !== "string" ||
    !PHASES.includes(checkpoint.phase) ||
    !Array.isArray(checkpoint.completedNodeIds) ||
    !Array.isArray(checkpoint.nextNodeIds) ||
    state === undefined ||
    state === null ||
    state.input === undefined
  ) {
    throw new CheckpointError("CHECKPOINT_CORRUPT", `${path} does not contain a valid Omega workflow checkpoint`);
  }
  if (saved.runId !== runId) {
    throw new CheckpointError("CHECKPOINT_RUN_MISMATCH", `${path} belongs to run "${String(saved.runId)}", not "${runId}"`);
  }
  return saved as SavedCheckpoint;
}
