import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel, scriptedModel, type ScriptedModel, type ScriptedTurn } from "@future-agi/omega-core/testing";
import { StageError } from "../src/engine/errors.ts";
import type { InvestigatorSettings } from "../src/engine/investigator/model.ts";
import { loadFailure } from "../src/engine/stages.ts";
import type { FailedCiRun, Investigation } from "../src/engine/types.ts";
import { projectRoot, sampleFixture } from "./helpers.ts";
import assert from "node:assert/strict";

export const sampleFailure: FailedCiRun = loadFailure(sampleFixture);
export const sampleScript = join(projectRoot, "fixtures", "model-scripts", "investigator-type-check.json");

export function failureWith(log: string[], changedFiles: string[] = sampleFailure.changedFiles): FailedCiRun {
  return { ...sampleFailure, failedJob: { ...sampleFailure.failedJob, log }, changedFiles };
}

/** A diagnosis that is valid for the sample fixture (a TypeScript failure in src/cart/total.ts). */
export function diagnosis(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    category: "type_check",
    confidence: 0.93,
    rootCause: "The pull request introduced two TypeScript compile errors in src/cart/total.ts.",
    evidence: [
      { line: 4, quote: "src/cart/total.ts(17,32): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'." },
      { line: 5, quote: "src/cart/total.ts(24,5): error TS2322: Type 'undefined' is not assignable to type 'number'." }
    ],
    suspectedFiles: ["src/cart/total.ts"],
    recommendedAction: { type: "attempt_repair", detail: "Fix the argument type and handle the undefined return." },
    repairRisk: "medium",
    humanReviewRequired: false,
    ...overrides
  };
}

export const reply = (overrides: Record<string, unknown> = {}): string => JSON.stringify(diagnosis(overrides));

export function settingsFor(
  turns: ScriptedTurn[],
  options: { timeoutMs?: number; maxRepairs?: number } = {}
): { settings: InvestigatorSettings; model: ScriptedModel } {
  const model = scriptedModel({ id: "scripted-test", turns });
  return {
    model,
    settings: {
      model: { provider: model, label: "scripted-test", kind: "scripted" },
      timeoutMs: options.timeoutMs ?? 5_000,
      maxRepairs: options.maxRepairs ?? 1
    }
  };
}

/** A model that fails the test if it is ever asked anything: for stages that must not call the model again. */
export function forbiddenModel(): { settings: InvestigatorSettings; model: ScriptedModel } {
  const model = functionModel({ id: "forbidden", respond: () => new Error("the model must not be called") });
  return { model, settings: { model: { provider: model, label: "forbidden", kind: "scripted" }, timeoutMs: 1_000, maxRepairs: 1 } };
}

/** What the model was sent, as one string: every message that carries text. */
export function sentText(model: ScriptedModel, call = 0): string {
  const request = model.requests[call];
  assert.ok(request, `no model request ${call}`);
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
}

export function jsonEscaped(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

export async function expectFailure(promise: Promise<unknown>, code: string, pattern?: RegExp): Promise<StageError> {
  let caught: unknown;
  await promise.then(
    () => assert.fail(`expected ${code}, but the call succeeded`),
    (error: unknown) => {
      caught = error;
    }
  );
  assert.ok(caught instanceof StageError, `expected a StageError, got ${String(caught)}`);
  assert.equal(caught.code, code, caught.message);
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

export function investigationOf(overrides: Partial<Investigation> = {}): Investigation {
  return {
    category: "type_check",
    confidence: 0.93,
    rootCause: "The pull request introduced two TypeScript compile errors in src/cart/total.ts.",
    evidence: [
      { line: 4, text: sampleFailure.failedJob.log[3] ?? "" },
      { line: 5, text: sampleFailure.failedJob.log[4] ?? "" }
    ],
    suspectedFiles: ["src/cart/total.ts"],
    unverifiedSuspectedFiles: [],
    recommendedAction: { type: "attempt_repair", detail: "Fix the argument type and handle the undefined return." },
    repairRisk: "medium",
    humanReviewRequired: false,
    provenance: {
      agent: "failure-investigator",
      provider: "scripted-test",
      providerKind: "scripted",
      model: null,
      modelCalls: 1,
      repairs: 0,
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      providerRequests: null,
      failedProviderRequests: null,
      providerRetries: null,
      modelLatencyMs: null,
      firstByteMs: null,
      durationMs: 1
    },
    ...overrides
  };
}

const scriptDirs: string[] = [];

/** Writes a model script file for the CLI, which replays it in a separate process. */
export function writeScript(turns: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "redline-script-"));
  scriptDirs.push(dir);
  const path = join(dir, "script.json");
  writeFileSync(path, JSON.stringify({ turns }));
  return path;
}

export function cleanupScripts(): void {
  for (const dir of scriptDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
