import { readFileSync } from "node:fs";
import { basename } from "node:path";
import {
  createOllamaChatProvider,
  createProviderFromModel,
  createRetryingModelProvider,
  globalModelFetch,
  modelRetryEnabled,
  resolveModelStreamStallLimits,
  withRefusedRetry
} from "@future-agi/omega-core";
import type { ModelProvider, OllamaChatProviderOptions } from "@future-agi/omega-core";
import { ConfigurationError } from "../errors.ts";
import { TelemetryHub, instrumentFetch, type RequestContext } from "./telemetry.ts";

export const MODEL_ENV = "REDLINE_INVESTIGATOR_MODEL";
export const TIMEOUT_ENV = "REDLINE_INVESTIGATOR_TIMEOUT_MS";
export const OLLAMA_HOST_ENV = "OLLAMA_HOST";
export const OLLAMA_CONTEXT_ENV = "REDLINE_OLLAMA_NUM_CTX";
export const OLLAMA_PREDICT_ENV = "REDLINE_OLLAMA_NUM_PREDICT";
export const OLLAMA_TEMPERATURE_ENV = "REDLINE_OLLAMA_TEMPERATURE";
export const OLLAMA_THINK_ENV = "REDLINE_OLLAMA_THINK";
export const OLLAMA_FIRST_BYTE_ENV = "REDLINE_OLLAMA_FIRST_BYTE_TIMEOUT_MS";
export const DEFAULT_OLLAMA_FIRST_BYTE_TIMEOUT_MS = 300_000;
export const MIN_FIRST_BYTE_TIMEOUT_MS = 1_000;
export const MAX_FIRST_BYTE_TIMEOUT_MS = 1_800_000;
/** Retries Omega's provider wrapper may make for a transport error, on top of its single resend of a stalled stream. */
export const OLLAMA_TRANSPORT_RETRIES = 1;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_REPAIRS = 1;

/** The model settings a live provider runs under, recorded so a log explains what a request was held to. Holds no secrets. */
export type ProviderConfig = {
  model: string;
  numCtx: number;
  numPredict: number;
  temperature: number;
  think: boolean;
  firstByteTimeoutMs: number | null;
  streamIdleTimeoutMs: number | null;
  transportRetries: number;
  stallResends: number;
};

export type InvestigatorModel = {
  provider: ModelProvider;
  /** `vendor:model` for a live model, `scripted-replay:<file>` for recorded replies. Recorded in the log and the report. */
  label: string;
  kind: "live" | "scripted";
  /** Request-level telemetry of a provider that supports it (Ollama). Absent for scripted replies and other providers. */
  telemetry?: { hub: TelemetryHub; config: ProviderConfig };
};

export type InvestigatorSettings = {
  model: InvestigatorModel;
  /** The deadline of one investigation attempt, which covers every request, resend and repair turn inside it. */
  timeoutMs: number;
  maxRepairs: number;
  /** Configuration problems that do not stop a run but explain surprises, such as an attempt deadline shorter than a model limit. */
  warnings?: string[];
};

export type ModelOptions = {
  /** A `vendor:model` id such as `openai:gpt-4o-mini` or `ollama:qwen3:4b`. */
  model?: string | undefined;
  /** A JSON file of recorded replies, for tests and key-free demos. Wins over `model`. */
  modelScript?: string | undefined;
  timeoutMs?: number | undefined;
  maxRepairs?: number | undefined;
  env?: Record<string, string | undefined>;
};

const MODEL_SPEC = /^[a-z][a-z0-9_-]*:\S+$/i;

function ollamaNumber(env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number, integer: boolean): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new ConfigurationError(`${name} must be ${integer ? "a whole number" : "a number"} between ${min} and ${max}`);
  }
  return value;
}

function ollamaThink(env: Record<string, string | undefined>): boolean {
  const value = env[OLLAMA_THINK_ENV]?.trim().toLowerCase();
  if (!value || value === "false") return false;
  if (value === "true") return true;
  throw new ConfigurationError(`${OLLAMA_THINK_ENV} must be true or false`);
}

export function parseTimeout(value: string | number | undefined, source: string): number {
  if (value === undefined || value === "") return DEFAULT_TIMEOUT_MS;
  const timeout = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(timeout) || timeout < MIN_TIMEOUT_MS || timeout > MAX_TIMEOUT_MS) {
    throw new ConfigurationError(`${source} must be a whole number of milliseconds between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
  }
  return timeout;
}

type ScriptTurn = { json: unknown } | { text: string } | { error: string } | { hang: true };

/** Reads a model script: `{ "turns": [ { "json": {…} } | { "text": "…" } | { "error": "…" } | { "hang": true } ] }`. */
export async function loadModelScript(path: string): Promise<InvestigatorModel> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigurationError(`cannot read model script ${path}: ${(error as Error).message}`);
  }
  const turns = (parsed as { turns?: unknown } | null)?.turns;
  if (!Array.isArray(turns) || turns.length === 0) {
    throw new ConfigurationError(`model script ${path} must contain a non-empty "turns" array`);
  }
  const { scriptedModel } = await import("@future-agi/omega-core/testing");
  const converted = turns.map((turn: ScriptTurn, index) => {
    if (typeof turn === "object" && turn !== null) {
      if ("json" in turn) return JSON.stringify(turn.json);
      if ("text" in turn && typeof turn.text === "string") return turn.text;
      if ("error" in turn && typeof turn.error === "string") return new Error(turn.error);
      if ("hang" in turn && turn.hang === true) return () => new Promise<never>(() => undefined);
    }
    throw new ConfigurationError(`model script ${path}: turn ${index + 1} must have "json", "text", "error" or "hang"`);
  });
  const provider = scriptedModel({ id: "scripted-replay", turns: converted });
  return { provider, label: `scripted-replay:${basename(path)}`, kind: "scripted" };
}

/**
 * Chooses the investigator's model. There is deliberately no default: Omega's built-in `echo` model would produce
 * a meaningless "diagnosis", and a hidden fallback would hide a setup problem.
 */
export async function resolveInvestigatorSettings(options: ModelOptions = {}): Promise<InvestigatorSettings> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs !== undefined ? parseTimeout(options.timeoutMs, "the investigator timeout") : parseTimeout(env[TIMEOUT_ENV], TIMEOUT_ENV);
  const maxRepairs = options.maxRepairs ?? DEFAULT_MAX_REPAIRS;

  if (options.modelScript !== undefined) {
    return { model: await loadModelScript(options.modelScript), timeoutMs, maxRepairs };
  }
  const spec = (options.model ?? env[MODEL_ENV])?.trim();
  if (spec === undefined || spec === "") {
    throw new ConfigurationError(
      `no investigator model is configured. Pass --model <vendor:model> (for example ollama:qwen3:4b) or set ${MODEL_ENV}; ` +
        "hosted providers may require an API key. Or pass --model-script <file> to replay recorded replies."
    );
  }
  if (!MODEL_SPEC.test(spec)) {
    throw new ConfigurationError(`invalid model "${spec}": expected <vendor>:<model>, for example openai:gpt-4o-mini`);
  }
  if (spec.slice(0, spec.indexOf(":")).toLowerCase() === "ollama") {
    const host = env[OLLAMA_HOST_ENV]?.trim();
    let baseUrl = "http://localhost:11434";
    if (host) {
      let url: URL;
      try {
        url = new URL(/^https?:\/\//i.test(host) ? host : `http://${host}`);
      } catch {
        throw new ConfigurationError(`${OLLAMA_HOST_ENV} must be an HTTP(S) Ollama server root, for example http://localhost:11434`);
      }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
        throw new ConfigurationError(`${OLLAMA_HOST_ENV} must be an HTTP(S) Ollama server root without credentials, path, query or fragment`);
      }
      const explicitPort = /^(?:https?:\/\/)?(?:\[[^\]]*\]|[^/:]*):\d+/i.test(host);
      if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
      if (!explicitPort && url.protocol === "http:") url.port = "11434";
      baseUrl = url.toString().replace(/\/+$/, "");
    }
    const apiKey = env.OLLAMA_API_KEY?.trim();
    const modelName = spec.slice(spec.indexOf(":") + 1);
    const firstByteTimeoutMs = ollamaNumber(env, OLLAMA_FIRST_BYTE_ENV, DEFAULT_OLLAMA_FIRST_BYTE_TIMEOUT_MS, MIN_FIRST_BYTE_TIMEOUT_MS, MAX_FIRST_BYTE_TIMEOUT_MS, true);
    const numCtx = ollamaNumber(env, OLLAMA_CONTEXT_ENV, 8192, 2048, 32768, true);
    const numPredict = ollamaNumber(env, OLLAMA_PREDICT_ENV, 1024, 128, 4096, true);
    const temperature = ollamaNumber(env, OLLAMA_TEMPERATURE_ENV, 0.1, 0, 2, false);
    const think = ollamaThink(env);

    // What a request will really be held to: Omega applies its own defaults (and OMEGA_MODEL_* variables) to anything not set here.
    const limits = resolveModelStreamStallLimits({ firstByteTimeoutMs });
    const hub = new TelemetryHub();
    const context: RequestContext = {
      provider: spec,
      model: modelName,
      firstByteTimeoutMs: limits.firstByteMs ?? null,
      streamIdleTimeoutMs: limits.idleMs ?? null,
      attemptDeadlineMs: timeoutMs
    };
    // `firstByteTimeoutMs` is read by Omega's stream guard (modelCall) but is not declared on the Ollama option type.
    const providerOptions: OllamaChatProviderOptions & { firstByteTimeoutMs: number } = {
      id: spec,
      model: modelName,
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      nativeStructuredOutput: true,
      think,
      numCtx,
      options: { num_predict: numPredict, temperature },
      // The idle limit stays off (loading a model before the first byte can take minutes), and each request is bounded by the
      // first-byte limit and by the attempt deadline instead. Setting a wall-clock limit also makes Omega tie the HTTP request to
      // its abort signal: without one, a request whose first byte timed out keeps running on the server and delays the retry.
      timeoutMs: 0,
      totalTimeoutMs: timeoutMs,
      firstByteTimeoutMs,
      fetch: instrumentFetch(globalModelFetch(), hub, context)
    };
    const physical = createOllamaChatProvider(providerOptions);
    // Omega's retry wrapper resends a stalled stream once, and retries a transport error up to `maxRetries` times. The default of
    // 3 would stack under the workflow's own retries, so it is held to one.
    const retries = modelRetryEnabled(env.OMEGA_MODEL_RETRY, true);
    const provider = retries ? createRetryingModelProvider(physical, withRefusedRetry({ maxRetries: OLLAMA_TRANSPORT_RETRIES })) : physical;
    const warnings: string[] = [];
    if (limits.firstByteMs !== undefined && timeoutMs < limits.firstByteMs) {
      warnings.push(
        `the investigator attempt deadline (${timeoutMs} ms) is shorter than the first-byte timeout (${limits.firstByteMs} ms), so a slow first response ends the attempt before the model limit applies; raise ${TIMEOUT_ENV}`
      );
    }
    return {
      model: {
        provider,
        label: spec,
        kind: "live",
        telemetry: {
          hub,
          config: {
            model: modelName,
            numCtx,
            numPredict,
            temperature,
            think,
            firstByteTimeoutMs: limits.firstByteMs ?? null,
            streamIdleTimeoutMs: limits.idleMs ?? null,
            transportRetries: retries ? OLLAMA_TRANSPORT_RETRIES : 0,
            stallResends: retries ? 1 : 0
          }
        }
      },
      timeoutMs,
      maxRepairs,
      ...(warnings.length > 0 ? { warnings } : {})
    };
  }
  return { model: { provider: createProviderFromModel(spec), label: spec, kind: "live" }, timeoutMs, maxRepairs };
}
