import { isFailureCategory, isTransientCategory, type FailureCategory } from "./investigator/failure.ts";

export type InvestigatorErrorCode =
  | "INVESTIGATOR_NOT_CONFIGURED"
  | "INVESTIGATOR_PROVIDER_ERROR"
  | "INVESTIGATOR_TIMEOUT"
  | "INVESTIGATOR_MALFORMED_OUTPUT"
  | "INVESTIGATOR_UNSUPPORTED_RESPONSE"
  | "INVESTIGATOR_INVALID_EVIDENCE"
  | "INVESTIGATOR_UNEXPECTED_TOOL_CALL";

/** Codes of the GitHub REST client and the ingestion that builds a failure from it. */
export const GITHUB_ERROR_CODES = [
  "GITHUB_NOT_CONFIGURED",
  "GITHUB_UNAUTHORIZED",
  "GITHUB_FORBIDDEN",
  "GITHUB_NOT_FOUND",
  "GITHUB_GONE",
  "GITHUB_RATE_LIMITED",
  "GITHUB_SERVER_ERROR",
  "GITHUB_NETWORK_ERROR",
  "GITHUB_TIMEOUT",
  "GITHUB_BAD_RESPONSE",
  "GITHUB_REQUEST_REJECTED",
  "GITHUB_LOG_TOO_LARGE",
  "GITHUB_RUN_NOT_FAILED",
  "GITHUB_NO_FAILED_JOB",
  "GITHUB_LOGS_UNAVAILABLE"
] as const;
export type GitHubErrorCode = (typeof GITHUB_ERROR_CODES)[number];

export type StageErrorCode =
  | "FIXTURE_NOT_FOUND"
  | "FIXTURE_UNREADABLE"
  | "FIXTURE_INVALID_JSON"
  | "FIXTURE_INVALID_SCHEMA"
  | "INVALID_STAGE_INPUT"
  | "INJECTED_FAILURE"
  | GitHubErrorCode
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

/** The cause each investigator error code stands for when the caller does not name a more precise one. */
const DEFAULT_CATEGORY: Record<InvestigatorErrorCode, FailureCategory> = {
  INVESTIGATOR_NOT_CONFIGURED: "auth",
  INVESTIGATOR_PROVIDER_ERROR: "unknown",
  INVESTIGATOR_TIMEOUT: "attempt_deadline",
  INVESTIGATOR_MALFORMED_OUTPUT: "invalid_output",
  INVESTIGATOR_UNSUPPORTED_RESPONSE: "unsupported_response",
  INVESTIGATOR_INVALID_EVIDENCE: "invalid_evidence",
  INVESTIGATOR_UNEXPECTED_TOOL_CALL: "tool_call"
};

const CATEGORY_TAG = /INVESTIGATOR_[A-Z_]+: \[([a-z_]+)\]/;

/**
 * Omega hands a failed tool step's error to `retryOn` as a plain `Error` with only its message, so the code and the failure
 * category are written into the message too: `INVESTIGATOR_PROVIDER_ERROR: [first_byte_timeout] …`. Model and provider text
 * is truncated: it can echo request content.
 */
export function investigatorError(code: InvestigatorErrorCode, detail: string, category: FailureCategory = DEFAULT_CATEGORY[code]): StageError {
  const text = detail.length > MAX_ERROR_TEXT ? `${detail.slice(0, MAX_ERROR_TEXT)}…` : detail;
  return new StageError("investigate_failure", code, `${code}: [${category}] ${text}`);
}

/** The failure category an investigator error message carries, if it carries one. */
export function failureCategoryOf(error: unknown): FailureCategory | undefined {
  const tag = CATEGORY_TAG.exec(error instanceof Error ? error.message : String(error))?.[1];
  return tag !== undefined && isFailureCategory(tag) ? tag : undefined;
}

/**
 * Whether asking the model again can help. A stalled or slow model, a dropped connection or a server error may clear by
 * themselves. A rejected key, a missing model, a reply that broke the schema, evidence that is not in the log, a refusal or a
 * tool call will fail the same way again, so they are not retried here (a failed run is still resumed later by the watcher,
 * which is a visible, bounded retry rather than a blind one). An error with no category keeps the old rule: retry unless the
 * model is not configured.
 */
export function isRetryableInvestigatorFailure(error: unknown): boolean {
  const category = failureCategoryOf(error);
  if (category !== undefined) return isTransientCategory(category);
  const message = error instanceof Error ? error.message : String(error);
  return !message.includes("INVESTIGATOR_NOT_CONFIGURED");
}

/** A GitHub ingestion failure of the `load_failure` stage. The code is also in the message because Omega's `retryOn` sees only that. */
export function githubStageError(code: GitHubErrorCode, detail: string): StageError {
  const text = detail.length > MAX_ERROR_TEXT ? `${detail.slice(0, MAX_ERROR_TEXT)}…` : detail;
  return new StageError("load_failure", code, `${code}: ${text}`);
}

/**
 * These cannot be fixed by asking GitHub again, so the stage is not retried: a bad or under-privileged token, a missing
 * repository, or a run that has nothing to investigate.
 */
const PERMANENT_INGEST_CODES: readonly GitHubErrorCode[] = [
  "GITHUB_NOT_CONFIGURED",
  "GITHUB_UNAUTHORIZED",
  "GITHUB_FORBIDDEN",
  "GITHUB_NOT_FOUND",
  "GITHUB_RUN_NOT_FAILED",
  "GITHUB_NO_FAILED_JOB",
  "GITHUB_LOGS_UNAVAILABLE",
  "GITHUB_LOG_TOO_LARGE"
];

/** Failures that mean this exact workflow run can never be investigated (not an outage or a setup problem). */
const UNINVESTIGABLE_CODES: readonly GitHubErrorCode[] = ["GITHUB_RUN_NOT_FAILED", "GITHUB_NO_FAILED_JOB", "GITHUB_LOGS_UNAVAILABLE", "GITHUB_LOG_TOO_LARGE"];

function codeIn(message: string, codes: readonly GitHubErrorCode[]): GitHubErrorCode | undefined {
  return codes.find((code) => new RegExp(`\\b${code}\\b`).test(message));
}

export function isRetryableIngestFailure(error: unknown): boolean {
  return codeIn(error instanceof Error ? error.message : String(error), PERMANENT_INGEST_CODES) === undefined;
}

/** The code when a failed run's error says it can never be investigated, otherwise `undefined`. */
export function uninvestigableCode(message: string): GitHubErrorCode | undefined {
  return codeIn(message, UNINVESTIGABLE_CODES);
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
