/**
 * Why a model request or a whole investigation attempt failed, and whether asking again can help.
 *
 * This file imports nothing heavy: `errors.ts`, which the command line loads before anything else, depends on it.
 */
export const FAILURE_CATEGORIES = [
  "first_byte_timeout",
  "stream_idle_timeout",
  "call_timeout",
  "attempt_deadline",
  "network",
  "server_error",
  "rate_limited",
  "auth",
  "client_error",
  "invalid_output",
  "invalid_evidence",
  "unsupported_response",
  "tool_call",
  "unknown"
] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

/**
 * Transient causes may clear by themselves, so one more attempt is worthwhile. Everything else (a rejected key, a missing
 * model, a reply that broke the schema or cited evidence that is not in the log) will fail the same way again, so retrying
 * it only spends minutes of model time. `unknown` stays retryable so an error nobody classified is not turned into a
 * permanent failure by accident.
 */
const TRANSIENT: ReadonlySet<FailureCategory> = new Set([
  "first_byte_timeout",
  "stream_idle_timeout",
  "call_timeout",
  "attempt_deadline",
  "network",
  "server_error",
  "rate_limited",
  "unknown"
]);

export function isTransientCategory(category: FailureCategory): boolean {
  return TRANSIENT.has(category);
}

export function isFailureCategory(value: string): value is FailureCategory {
  return (FAILURE_CATEGORIES as readonly string[]).includes(value);
}

export function categoryFromHttpStatus(status: number): FailureCategory {
  if (status === 401 || status === 403) return "auth";
  if (status === 408) return "call_timeout";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "client_error";
}

const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET"]);
/** The `code` of Omega's `ModelStreamStalledError`; read by value so errors from another copy of the package match too. */
const STREAM_STALLED_CODE = "MODEL_STREAM_STALLED";

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== null && typeof current === "object" && chain.length < 6 && !chain.includes(current)) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

/** Classifies what a failed model call threw (or what aborted its request). Reads error types and fields, never the prompt. */
export function classifyFailure(error: unknown, signal?: AbortSignal | null): FailureCategory {
  const chain = causeChain(error);
  if (signal?.aborted === true) chain.push(...causeChain(signal.reason));
  for (const entry of chain) {
    if ((entry as { code?: unknown }).code === STREAM_STALLED_CODE) {
      return (entry as { phase?: unknown }).phase === "idle" ? "stream_idle_timeout" : "first_byte_timeout";
    }
  }
  for (const entry of chain) {
    const status = (entry as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400) return categoryFromHttpStatus(status);
  }
  for (const entry of chain) {
    const name = (entry as { name?: unknown }).name;
    const message = typeof (entry as { message?: unknown }).message === "string" ? (entry as { message: string }).message : "";
    if (name === "TimeoutError" || /aborted due to timeout/i.test(message)) return "call_timeout";
    if (/\bAPI key\b/i.test(message) || /\bfailed: 40[13]\b/.test(message)) return "auth";
    const code = (entry as { code?: unknown }).code;
    if ((typeof code === "string" && NETWORK_CODES.has(code)) || (entry instanceof TypeError && /fetch failed/i.test(message))) return "network";
  }
  for (const entry of chain) {
    if ((entry as { name?: unknown }).name === "AbortError") return "attempt_deadline";
  }
  return "unknown";
}
