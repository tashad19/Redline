import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { createProviderFromModel } from "@future-agi/omega-core";
import type { ModelProvider } from "@future-agi/omega-core";
import { ConfigurationError } from "../errors.ts";

export const MODEL_ENV = "REDLINE_INVESTIGATOR_MODEL";
export const TIMEOUT_ENV = "REDLINE_INVESTIGATOR_TIMEOUT_MS";
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_REPAIRS = 1;

export type InvestigatorModel = {
  provider: ModelProvider;
  /** `vendor:model` for a live model, `scripted-replay:<file>` for recorded replies. Recorded in the log and the report. */
  label: string;
  kind: "live" | "scripted";
};

export type InvestigatorSettings = {
  model: InvestigatorModel;
  timeoutMs: number;
  maxRepairs: number;
};

export type ModelOptions = {
  /** A `vendor:model` id such as `openai:gpt-4o-mini`; the key comes from that vendor's environment variable. */
  model?: string | undefined;
  /** A JSON file of recorded replies, for tests and key-free demos. Wins over `model`. */
  modelScript?: string | undefined;
  timeoutMs?: number | undefined;
  maxRepairs?: number | undefined;
  env?: Record<string, string | undefined>;
};

const MODEL_SPEC = /^[a-z][a-z0-9_-]*:\S+$/i;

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
      `no investigator model is configured. Pass --model <vendor:model> (for example openai:gpt-4o-mini) or set ${MODEL_ENV}, ` +
        "and provide that vendor's API key; or pass --model-script <file> to replay recorded replies."
    );
  }
  if (!MODEL_SPEC.test(spec)) {
    throw new ConfigurationError(`invalid model "${spec}": expected <vendor>:<model>, for example openai:gpt-4o-mini`);
  }
  return { model: { provider: createProviderFromModel(spec), label: spec, kind: "live" }, timeoutMs, maxRepairs };
}
