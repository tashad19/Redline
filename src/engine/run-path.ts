import { join, resolve } from "node:path";
import { CheckpointError } from "./errors.ts";
import { pathWithin } from "./safe-path.ts";

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function runDirectory(runsDir: string, runId: string): string {
  if (!RUN_ID.test(runId) || runId.includes("..")) {
    throw new CheckpointError("INVALID_RUN_ID", `run id must be 1-64 letters, digits, ".", "_" or "-", starting with a letter or digit`);
  }
  return pathWithin(runsDir, join(resolve(runsDir), runId));
}
