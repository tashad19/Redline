export type InvestigatorErrorCode =
  | "INVESTIGATOR_NOT_CONFIGURED"
  | "INVESTIGATOR_PROVIDER_ERROR"
  | "INVESTIGATOR_TIMEOUT"
  | "INVESTIGATOR_MALFORMED_OUTPUT"
  | "INVESTIGATOR_UNSUPPORTED_RESPONSE"
  | "INVESTIGATOR_INVALID_EVIDENCE"
  | "INVESTIGATOR_UNEXPECTED_TOOL_CALL";

export type StageErrorCode =
  | "FIXTURE_NOT_FOUND"
  | "FIXTURE_UNREADABLE"
  | "FIXTURE_INVALID_JSON"
  | "FIXTURE_INVALID_SCHEMA"
  | "INVALID_STAGE_INPUT"
  | "INJECTED_FAILURE"
  | InvestigatorErrorCode;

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

const MAX_ERROR_TEXT = 300;

/**
 * Omega hands a failed tool step's error to `retryOn` as a plain `Error` with only its message, so the code is also
 * written into the message. Model and provider text is truncated: it can echo request content.
 */
export function investigatorError(code: InvestigatorErrorCode, detail: string): StageError {
  const text = detail.length > MAX_ERROR_TEXT ? `${detail.slice(0, MAX_ERROR_TEXT)}…` : detail;
  return new StageError("investigate_failure", code, `${code}: ${text}`);
}

/** A missing key or model is a setup problem; asking the model again cannot fix it. Everything else may succeed on a new attempt. */
export function isRetryableInvestigatorFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return !message.includes("INVESTIGATOR_NOT_CONFIGURED");
}

/** The investigator model is not set up. Raised before any workflow work starts, and reported as a usage error. */
export class ConfigurationError extends Error {
  readonly code = "INVESTIGATOR_NOT_CONFIGURED";

  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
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
