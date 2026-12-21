/**
 * Turns an investigator event into one line for the terminal, or `undefined` for events that are only for the log. It reads
 * numbers and categories from the event data and nothing else: no prompt, no response text, no header, no URL.
 */
const seconds = (ms: unknown): string => (typeof ms === "number" ? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s` : "?");
const count = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function describeInvestigatorProgress(event: string, data: Record<string, unknown> = {}): string[] {
  switch (event) {
    case "investigator.started": {
      const settings = data.modelSettings as Record<string, unknown> | undefined;
      const limits =
        settings === undefined
          ? ""
          : `; model limits: first byte ${seconds(settings.firstByteTimeoutMs)}, stream idle ${seconds(settings.streamIdleTimeoutMs)}`;
      const warnings = Array.isArray(data.warnings) ? data.warnings.map((warning) => `warning: ${String(warning)}`) : [];
      return [`Investigator started (attempt deadline ${seconds(data.attemptDeadlineMs)}${limits}).`, ...warnings];
    }
    case "investigator.model_request":
      return ["Sending model request..."];
    case "investigator.provider_request": {
      const n = count(data.request) ? data.request : "?";
      const retry = count(data.retryOf) ? `, sent again after request ${data.retryOf} failed (waited ${seconds(data.backoffMs)})` : "";
      if (data.outcome === "ok") {
        const tokens =
          count(data.inputTokens) && count(data.outputTokens)
            ? `; ${data.inputTokens} input + ${data.outputTokens} generated tokens`
            : count(data.inputTokens)
              ? `; ${data.inputTokens} input tokens`
              : "";
        const firstByte = count(data.firstByteMs) ? `, first byte after ${seconds(data.firstByteMs)}` : "";
        return [`Model request ${n} succeeded in ${seconds(data.totalMs)}${firstByte}${tokens}${retry}.`];
      }
      const cause = typeof data.failureCategory === "string" ? data.failureCategory : "unknown";
      const verdict = data.retryable === true ? "may clear, so it can be retried" : "will not be retried";
      return [`Model request ${n} failed after ${seconds(data.totalMs)}: ${cause} (${verdict})${retry}.`];
    }
    case "investigator.model_response":
      return ["Model response received; validating."];
    case "investigator.model_failure":
      return ["Model request failed."];
    case "investigator.timeout":
      return ["Investigator attempt timed out."];
    case "investigator.attempt_failed": {
      const cause = typeof data.category === "string" ? data.category : "unknown";
      return [`Investigation attempt failed: ${cause} (${data.retryable === true ? "retryable" : "not retryable"}).`];
    }
    default:
      return [];
  }
}
