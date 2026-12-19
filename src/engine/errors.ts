export type StageErrorCode =
  | "FIXTURE_NOT_FOUND"
  | "FIXTURE_UNREADABLE"
  | "FIXTURE_INVALID_JSON"
  | "FIXTURE_INVALID_SCHEMA"
  | "INVALID_STAGE_INPUT"
  | "INJECTED_FAILURE";

/** A stage failed for a reason Redline understands; the code is logged in execution.log.jsonl. */
export class StageError extends Error {
  readonly code: StageErrorCode;
  readonly stage: string;

  constructor(stage: string, code: StageErrorCode, message: string) {
    super(`[${stage}] ${message}`);
    this.name = "StageError";
    this.stage = stage;
    this.code = code;
  }
}

export type CheckpointErrorCode = "CHECKPOINT_CORRUPT" | "CHECKPOINT_RUN_MISMATCH" | "INVALID_RUN_ID";

/** The saved run state cannot be trusted. Redline refuses to guess instead of silently starting over. */
export class CheckpointError extends Error {
  readonly code: CheckpointErrorCode;

  constructor(code: CheckpointErrorCode, message: string) {
    super(message);
    this.name = "CheckpointError";
    this.code = code;
  }
}

export function describeError(error: unknown): { message: string; code: string | null } {
  if (error instanceof StageError || error instanceof CheckpointError) {
    return { message: error.message, code: error.code };
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return { message: error.message, code: typeof code === "string" ? code : null };
  }
  return { message: String(error), code: null };
}
