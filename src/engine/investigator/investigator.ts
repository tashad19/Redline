import { OmegaStructuredOutputError, agent, createOmega } from "@future-agi/omega-core";
import { StageError, failureCategoryOf, investigatorError, isRetryableInvestigatorFailure } from "../errors.ts";
import type { FailedCiRun, Investigation } from "../types.ts";
import { classifyFailure } from "./failure.ts";
import type { InvestigatorSettings } from "./model.ts";
import { INSTRUCTIONS, INVESTIGATION_SCHEMA, INVESTIGATOR_ID, OUTPUT_DESCRIPTION, buildInvestigationInput } from "./prompt.ts";
import { sumTokens, tokenMetrics, type ProviderRequestEvent, type TokenMetrics } from "./telemetry.ts";
import { validateDiagnosis } from "./validate.ts";

export type InvestigatorLog = (event: string, data?: Record<string, unknown>) => void;
/** What the terminal is told as the investigation proceeds: an event name and, for some, its numbers (never prompt text). */
export type InvestigatorProgress = (event: string, data?: Record<string, unknown>) => void;

function describeFailure(error: unknown, requests: readonly ProviderRequestEvent[] = []): Error {
  if (error instanceof StageError) return error;
  if (error instanceof OmegaStructuredOutputError) {
    const problems = error.errors.slice(0, 3).join("; ");
    return investigatorError("INVESTIGATOR_MALFORMED_OUTPUT", `${error.kind} failure after ${error.repairs} repair turn(s): ${problems}`);
  }
  const message = error instanceof Error ? error.message : String(error);
  // When the thrown error says nothing about its cause (for example an error line inside an otherwise successful stream), the
  // HTTP layer's own record of the last failed request is the better evidence.
  const observed = [...requests].reverse().find((request) => request.outcome === "failed")?.failureCategory ?? undefined;
  const classified = classifyFailure(error);
  const category = classified === "unknown" && observed !== undefined ? observed : classified;
  // A missing key, or one the provider rejects (HTTP 401/403), is a setup problem that asking again cannot fix.
  if (category === "auth") return investigatorError("INVESTIGATOR_NOT_CONFIGURED", message);
  // A refusal or an empty turn surfaces from the runtime as a plain error; it is a bad reply, not a transport failure.
  if (/returned no user-visible content/i.test(message)) {
    return investigatorError("INVESTIGATOR_MALFORMED_OUTPUT", `empty reply: the model produced no visible content (it may have declined). ${message}`);
  }
  return investigatorError("INVESTIGATOR_PROVIDER_ERROR", message, category);
}

type RequestSummary = {
  providerRequests: number;
  failedProviderRequests: number;
  providerRetries: number;
  modelLatencyMs: number;
  firstByteMs: number | null;
  failedByCause: Record<string, number>;
};

/** What the attempt's HTTP requests add up to. Failed requests count: a stalled one cost its full wait. */
function summarizeRequests(requests: readonly ProviderRequestEvent[]): RequestSummary {
  const failed = requests.filter((request) => request.outcome === "failed");
  const failedByCause: Record<string, number> = {};
  for (const request of failed) failedByCause[request.failureCategory ?? "unknown"] = (failedByCause[request.failureCategory ?? "unknown"] ?? 0) + 1;
  return {
    providerRequests: requests.length,
    failedProviderRequests: failed.length,
    providerRetries: requests.filter((request) => request.retryOf !== null).length,
    modelLatencyMs: requests.reduce((sum, request) => sum + request.totalMs, 0),
    firstByteMs: requests.filter((request) => request.outcome === "ok").at(-1)?.firstByteMs ?? null,
    failedByCause
  };
}

/**
 * Runs the Failure Investigator: an Omega agent with no tools that returns a schema-validated diagnosis, which is then
 * checked against the supplied log. It diagnoses only. It cannot run commands, change files, push code or open pull
 * requests, and any attempt by the model to call a tool fails the investigation.
 *
 * Any failure throws a `StageError` with an `INVESTIGATOR_*` code. Nothing is retried or filled in here: the workflow's
 * retry policy decides whether to ask the model again, and a stage that never succeeds leaves no diagnosis at all.
 */
export async function investigate(failure: FailedCiRun, settings: InvestigatorSettings, log: InvestigatorLog): Promise<Investigation> {
  const { provider, label, kind, telemetry } = settings.model;
  const startedAt = Date.now();
  /** Model turns: responses plus turns that failed. One turn may be several HTTP requests (see the provider request events). */
  let modelCalls = 0;
  const responses: TokenMetrics[] = [];
  const requests: ProviderRequestEvent[] = [];
  const subscribe = (): (() => void) | undefined =>
    telemetry?.hub.subscribe((event) => {
      requests.push(event);
      log("investigator.provider_request", { ...event });
    });

  const app = createOmega({
    providers: [provider],
    maxTurns: 2,
    middleware: [{ name: "investigator-progress", beforeModel: () => { log("investigator.model_request"); } }],
    agents: [
      agent({
        id: INVESTIGATOR_ID,
        name: "Failure Investigator",
        description: "Diagnoses a failed CI job from its logs. Read-only: it has no tools.",
        instructions: INSTRUCTIONS,
        model: provider.id,
        tools: [],
        output: { schema: INVESTIGATION_SCHEMA, description: OUTPUT_DESCRIPTION }
      })
    ]
  });

  // A hung provider ignores the abort signal and never settles the run, so the deadline is enforced by a race.
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(investigatorError("INVESTIGATOR_TIMEOUT", `no valid reply within ${settings.timeoutMs} ms`));
    }, settings.timeoutMs);
  });

  // `timeoutMs` is kept for older readers of the log; it is the deadline of this whole attempt, not a per-request limit.
  // The model's own limits (first byte, stream idle) are listed apart so the two can never be confused again.
  log("investigator.started", {
    provider: label,
    providerKind: kind,
    timeoutMs: settings.timeoutMs,
    attemptDeadlineMs: settings.timeoutMs,
    logLines: failure.failedJob.log.length,
    ...(telemetry ? { model: telemetry.config.model, modelSettings: telemetry.config } : {}),
    ...(settings.warnings && settings.warnings.length > 0 ? { warnings: settings.warnings } : {})
  });

  const unsubscribe = subscribe();
  try {
    let result;
    try {
      const call = app.runJson(buildInvestigationInput(failure), {
        signal: controller.signal,
        maxRepairs: settings.maxRepairs,
        onModelResponse: (response, context) => {
          modelCalls += 1;
          const metrics = tokenMetrics(response.usage);
          responses.push(metrics);
          // `tokens` is the old field name: the total of input and output, not generated tokens. Use the explicit fields.
          log("investigator.model_response", { turn: context.turn, tokens: metrics.totalTokens, ...metrics });
        },
        onModelFailure: (failureInfo) => {
          modelCalls += 1;
          const lastFailed = [...requests].reverse().find((request) => request.outcome === "failed");
          log("investigator.model_failure", { turn: failureInfo.turn, durationMs: failureInfo.durationMs, category: lastFailed?.failureCategory ?? null });
        }
      });
      call.catch(() => undefined); // The race may already have settled; a late rejection must not become an unhandled one.
      result = await Promise.race([call, deadline]);
    } catch (error) {
      if (error instanceof StageError && error.code === "INVESTIGATOR_TIMEOUT") log("investigator.timeout", { timeoutMs: settings.timeoutMs });
      throw describeFailure(error, requests);
    } finally {
      clearTimeout(timer);
    }

    const toolCalls = result.run.toolResults;
    if (toolCalls.length > 0) {
      const names = [...new Set(toolCalls.map((call) => call.name))].join(", ");
      throw investigatorError("INVESTIGATOR_UNEXPECTED_TOOL_CALL", `the model tried to call tools (${names}) but the Failure Investigator has none`);
    }

    const diagnosis = validateDiagnosis(result.json, failure);
    const tokens = sumTokens(responses);
    const summary = summarizeRequests(requests);
    const live = telemetry !== undefined;
    const investigation: Investigation = {
      ...diagnosis,
      provenance: {
        agent: INVESTIGATOR_ID,
        provider: label,
        providerKind: kind,
        model: telemetry?.config.model ?? null,
        modelCalls,
        repairs: result.repairs,
        ...tokens,
        providerRequests: live ? summary.providerRequests : null,
        failedProviderRequests: live ? summary.failedProviderRequests : null,
        providerRetries: live ? summary.providerRetries : null,
        modelLatencyMs: live ? summary.modelLatencyMs : null,
        firstByteMs: live ? summary.firstByteMs : null,
        durationMs: Date.now() - startedAt
      }
    };
    log("investigator.completed", {
      category: investigation.category,
      confidence: investigation.confidence,
      evidence: investigation.evidence.length,
      humanReviewRequired: investigation.humanReviewRequired,
      modelCalls,
      repairs: result.repairs,
      ...tokens,
      ...(live ? { providerRequests: summary.providerRequests, failedProviderRequests: summary.failedProviderRequests, providerRetries: summary.providerRetries, modelLatencyMs: summary.modelLatencyMs, firstByteMs: summary.firstByteMs } : {})
    });
    return investigation;
  } catch (error) {
    // One record per failed attempt says why it failed and whether it will be retried, whatever stage of the attempt failed.
    const failed = describeFailure(error, requests);
    const summary = summarizeRequests(requests);
    log("investigator.attempt_failed", {
      code: failed instanceof StageError ? failed.code : null,
      category: failureCategoryOf(failed) ?? "unknown",
      retryable: isRetryableInvestigatorFailure(failed),
      modelTurns: modelCalls,
      ...(telemetry ? { ...summary } : {}),
      durationMs: Date.now() - startedAt
    });
    throw failed;
  } finally {
    unsubscribe?.();
  }
}
