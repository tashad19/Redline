import { OmegaStructuredOutputError, agent, createOmega } from "@future-agi/omega-core";
import { StageError, investigatorError } from "../errors.ts";
import type { FailedCiRun, Investigation } from "../types.ts";
import type { InvestigatorSettings } from "./model.ts";
import { INSTRUCTIONS, INVESTIGATION_SCHEMA, INVESTIGATOR_ID, OUTPUT_DESCRIPTION, buildInvestigationInput } from "./prompt.ts";
import { validateDiagnosis } from "./validate.ts";

export type InvestigatorLog = (event: string, data?: Record<string, unknown>) => void;

function describeFailure(error: unknown): Error {
  if (error instanceof StageError) return error;
  if (error instanceof OmegaStructuredOutputError) {
    const problems = error.errors.slice(0, 3).join("; ");
    return investigatorError("INVESTIGATOR_MALFORMED_OUTPUT", `${error.kind} failure after ${error.repairs} repair turn(s): ${problems}`);
  }
  const message = error instanceof Error ? error.message : String(error);
  // A missing key, or one the provider rejects (HTTP 401/403), is a setup problem that asking again cannot fix.
  if (/\bAPI key\b/i.test(message) || /\bfailed: 40[13]\b/.test(message)) return investigatorError("INVESTIGATOR_NOT_CONFIGURED", message);
  // A refusal or an empty turn surfaces from the runtime as a plain error; it is a bad reply, not a transport failure.
  if (/returned no user-visible content/i.test(message)) {
    return investigatorError("INVESTIGATOR_MALFORMED_OUTPUT", `empty reply: the model produced no visible content (it may have declined). ${message}`);
  }
  return investigatorError("INVESTIGATOR_PROVIDER_ERROR", message);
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
  const { provider, label, kind } = settings.model;
  const startedAt = Date.now();
  let modelCalls = 0;
  let totalTokens = 0;
  let sawUsage = false;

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

  log("investigator.started", { provider: label, providerKind: kind, timeoutMs: settings.timeoutMs, logLines: failure.failedJob.log.length });
  let result;
  try {
    const call = app.runJson(buildInvestigationInput(failure), {
      signal: controller.signal,
      maxRepairs: settings.maxRepairs,
      onModelResponse: (response, context) => {
        modelCalls += 1;
        const tokens = response.usage?.totalTokens;
        if (typeof tokens === "number") {
          sawUsage = true;
          totalTokens += tokens;
        }
        log("investigator.model_response", { turn: context.turn, tokens: typeof tokens === "number" ? tokens : null });
      },
      onModelFailure: (failureInfo) => {
        modelCalls += 1;
        log("investigator.model_failure", { turn: failureInfo.turn, durationMs: failureInfo.durationMs });
      }
    });
    call.catch(() => undefined); // The race may already have settled; a late rejection must not become an unhandled one.
    result = await Promise.race([call, deadline]);
  } catch (error) {
    if (error instanceof StageError && error.code === "INVESTIGATOR_TIMEOUT") log("investigator.timeout", { timeoutMs: settings.timeoutMs });
    throw describeFailure(error);
  } finally {
    clearTimeout(timer);
  }

  const toolCalls = result.run.toolResults;
  if (toolCalls.length > 0) {
    const names = [...new Set(toolCalls.map((call) => call.name))].join(", ");
    throw investigatorError("INVESTIGATOR_UNEXPECTED_TOOL_CALL", `the model tried to call tools (${names}) but the Failure Investigator has none`);
  }

  const diagnosis = validateDiagnosis(result.json, failure);
  const investigation: Investigation = {
    ...diagnosis,
    provenance: {
      agent: INVESTIGATOR_ID,
      provider: label,
      providerKind: kind,
      modelCalls,
      repairs: result.repairs,
      totalTokens: sawUsage ? totalTokens : null,
      durationMs: Date.now() - startedAt
    }
  };
  log("investigator.completed", {
    category: investigation.category,
    confidence: investigation.confidence,
    evidence: investigation.evidence.length,
    humanReviewRequired: investigation.humanReviewRequired,
    modelCalls,
    repairs: result.repairs
  });
  return investigation;
}
