import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import { markTestFetch } from "@future-agi/omega-core/testing";
import { ConfigurationError, StageError, failureCategoryOf, investigatorError, isRetryableInvestigatorFailure } from "../src/engine/errors.ts";
import { classifyFailure } from "../src/engine/investigator/failure.ts";
import { investigate } from "../src/engine/investigator/investigator.ts";
import { MAX_LOG_CHARS, buildUntrustedDocument, cleanLogLine, findEvidenceProblems, presentLog } from "../src/engine/investigator/log-view.ts";
import { DEFAULT_OLLAMA_FIRST_BYTE_TIMEOUT_MS, OLLAMA_FIRST_BYTE_ENV, resolveInvestigatorSettings } from "../src/engine/investigator/model.ts";
import { describeInvestigatorProgress } from "../src/engine/investigator/progress.ts";
import { sumTokens, tokenMetrics } from "../src/engine/investigator/telemetry.ts";
import { validateDiagnosis } from "../src/engine/investigator/validate.ts";
import { summarizeHistory, type LogRecord } from "../src/engine/log.ts";
import { runOrResume } from "../src/engine/run.ts";
import { buildMorningReport, planRepair, verifyPlan } from "../src/engine/stages.ts";
import { cleanupRun, logOf, newRunId, runPath, runsDir, sampleFixture, stageCounts } from "./helpers.ts";
import { diagnosis, expectFailure, failureWith, investigationOf, reply, sampleFailure } from "./investigator-helpers.ts";

const created: string[] = [];
after(() => created.forEach(cleanupRun));

// ---- A fake Ollama: it stalls, refuses, or streams NDJSON with the closing counters a real one sends --------------------------

type Step =
  | { stall: true }
  | { status: number; json?: unknown }
  | { content?: string; final?: Record<string, unknown>; delayMs?: number; errorLine?: string };

function ndjson(content: string, final: Record<string, unknown> | undefined, errorLine: string | undefined): string {
  const half = Math.ceil(content.length / 2);
  const closing =
    errorLine !== undefined
      ? { error: errorLine }
      : {
          model: "qwen3:4b",
          message: { role: "assistant", content: "" },
          done: true,
          done_reason: "stop",
          total_duration: 9_000_000_000,
          load_duration: 25_000_000,
          prompt_eval_count: 3000,
          prompt_eval_duration: 4_000_000_000,
          eval_count: 120,
          eval_duration: 5_000_000_000,
          ...final
        };
  return (
    [
      { model: "qwen3:4b", message: { role: "assistant", content: content.slice(0, half) }, done: false },
      { model: "qwen3:4b", message: { role: "assistant", content: content.slice(half) }, done: false },
      closing
    ]
      .map((line) => JSON.stringify(line))
      .join("\n") + "\n"
  );
}

type SeenRequest = { aborted: boolean; authorization: string | null };

/** The last step repeats. A stalled request never answers, and records whether its HTTP request was told to stop. */
function fakeOllama(steps: Step[]): { fetch: typeof fetch; requests: SeenRequest[] } {
  const requests: SeenRequest[] = [];
  const fetchImpl = markTestFetch((async (_url: unknown, init?: RequestInit) => {
    const index = requests.length;
    const seen: SeenRequest = { aborted: false, authorization: new Headers(init?.headers).get("authorization") };
    requests.push(seen);
    const step = steps[Math.min(index, steps.length - 1)] as Step;
    if ("stall" in step) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            seen.aborted = true;
            reject(init.signal?.reason);
          },
          { once: true }
        );
      });
    }
    if ("status" in step) return Response.json(step.json ?? { error: "failure" }, { status: step.status });
    if (step.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, step.delayMs));
    return new Response(ndjson(step.content ?? reply(), step.final, step.errorLine));
  }) as typeof fetch);
  return { fetch: fetchImpl, requests };
}

async function withFetch<T>(fetchImpl: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

const FIRST_BYTE = OLLAMA_FIRST_BYTE_ENV;
const settingsWith = (env: Record<string, string>, timeoutMs = 60_000) => resolveInvestigatorSettings({ model: "ollama:qwen3:4b", timeoutMs, env });

type Collected = { event: string; data: Record<string, any> };
function collect(): { events: Collected[]; log: (event: string, data?: Record<string, unknown>) => void; of: (name: string) => Record<string, any>[] } {
  const events: Collected[] = [];
  return {
    events,
    log: (event, data) => void events.push({ event, data: data ?? {} }),
    of: (name) => events.filter((entry) => entry.event === name).map((entry) => entry.data)
  };
}

function freshRun(label: string): string {
  const runId = newRunId(label);
  created.push(runId);
  return runId;
}

// ---- Configuration ----------------------------------------------------------------------------------------------------------

describe("Ollama first-byte timeout: configuration", () => {
  it("defaults to 300 s, can be overridden, and rejects values that make no sense", async () => {
    assert.equal(DEFAULT_OLLAMA_FIRST_BYTE_TIMEOUT_MS, 300_000);
    assert.equal((await settingsWith({})).model.telemetry?.config.firstByteTimeoutMs, 300_000);
    assert.equal((await settingsWith({ [FIRST_BYTE]: "240000" })).model.telemetry?.config.firstByteTimeoutMs, 240_000);
    for (const bad of ["999", "1800001", "abc", "1.5", "-5"]) {
      await assert.rejects(settingsWith({ [FIRST_BYTE]: bad }), (error: unknown) => error instanceof ConfigurationError && error.message.includes(FIRST_BYTE), bad);
    }
    // It belongs to Ollama only: other providers and recorded replies never read it.
    await resolveInvestigatorSettings({ model: "openai:gpt-4o-mini", env: { [FIRST_BYTE]: "abc" } });
  });

  it("records the limits the model really runs under, apart from the attempt deadline", async () => {
    const settings = await settingsWith({ [FIRST_BYTE]: "240000" }, 600_000);
    const config = settings.model.telemetry?.config;
    assert.equal(config?.firstByteTimeoutMs, 240_000);
    assert.equal(config?.streamIdleTimeoutMs, 180_000, "Omega's own default for the stream idle limit is left alone");
    assert.equal(config?.transportRetries, 1);
    assert.equal(config?.stallResends, 1);
    assert.equal(config?.numCtx, 8192);
    assert.equal(config?.numPredict, 1024);
    assert.equal(settings.timeoutMs, 600_000);
    assert.equal(settings.warnings, undefined);
  });

  it("warns when the attempt deadline is shorter than the first-byte limit, since the model limit could then never apply", async () => {
    const settings = await settingsWith({ [FIRST_BYTE]: "300000" }, 60_000);
    assert.equal(settings.warnings?.length, 1);
    assert.match(settings.warnings?.[0] ?? "", /60000 ms\) is shorter than the first-byte timeout \(300000 ms\)/);
    assert.ok(!JSON.stringify(settings.warnings).includes("sk-"), "no secrets in warnings");
  });

  it("with Omega's retries switched off, it reports no resends and no transport retries", async () => {
    const config = (await settingsWith({ OMEGA_MODEL_RETRY: "off" })).model.telemetry?.config;
    assert.equal(config?.transportRetries, 0);
    assert.equal(config?.stallResends, 0);
  });
});

// ---- The first-byte limit reaches the provider, and a stalled request is really stopped ------------------------------------------

describe("Ollama first-byte timeout: it reaches the provider and stops the request", () => {
  it("applies the configured limit (not Omega's 60 s default) and aborts every stalled HTTP request", { timeout: 60_000 }, async () => {
    const fake = fakeOllama([{ stall: true }]);
    const { events, log, of } = collect();
    const started = Date.now();
    const error = await withFetch(fake.fetch, async () => {
      // The stall resend belongs to Redline's provider wrapper (one resend, independent of maxRetries). OMEGA_MODEL_RETRY only governs the runtime layer, which skips errors the wrapper already retried, so it never adds requests.
      const settings = await settingsWith({ [FIRST_BYTE]: "1000", OMEGA_MODEL_RETRY: "off" }, 30_000);
      return expectFailure(investigate(sampleFailure, settings, log), "INVESTIGATOR_PROVIDER_ERROR", /first_byte_timeout/);
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1900 && elapsed < 15_000, `two 1 s limits applied, after ${elapsed} ms (Omega's default would be two minutes)`);

    assert.equal(fake.requests.length, 2);
    assert.deepEqual(fake.requests.map((request) => request.aborted), [true, true], "each request was told to stop, so the server does not keep working on it");
    assert.equal(failureCategoryOf(error), "first_byte_timeout");
    assert.equal(isRetryableInvestigatorFailure(error), true);

    const [started_] = of("investigator.started");
    assert.equal(started_?.attemptDeadlineMs, 30_000);
    assert.equal(started_?.timeoutMs, 30_000, "the old field name still means the attempt deadline");
    assert.equal(started_?.modelSettings.firstByteTimeoutMs, 1000, "the limit was passed through to the provider, not merely logged");
    const requests = of("investigator.provider_request");
    assert.deepEqual(requests.map((request) => [request.request, request.outcome, request.failureCategory, request.retryable, request.retryOf]), [
      [1, "failed", "first_byte_timeout", true, null],
      [2, "failed", "first_byte_timeout", true, 1]
    ]);
    for (const request of requests) {
      assert.equal(request.firstByteTimeoutMs, 1000);
      assert.equal(request.attemptDeadlineMs, 30_000);
      assert.ok(request.totalMs >= 900 && request.firstByteMs === null && request.status === null);
    }
    const [failed] = of("investigator.attempt_failed");
    assert.deepEqual([failed?.category, failed?.retryable, failed?.providerRequests, failed?.failedProviderRequests, failed?.providerRetries], ["first_byte_timeout", true, 2, 2, 1]);
    assert.ok(events.every((entry) => !JSON.stringify(entry).includes("TS2345")), "no log text in telemetry");
  });

  it("counts the provider's one resend of a stalled stream as a provider request, not as a second model call", { timeout: 60_000 }, async () => {
    const fake = fakeOllama([{ stall: true }, { final: { prompt_eval_count: 2200, eval_count: 90 } }]);
    const { log, of } = collect();
    const investigation = await withFetch(fake.fetch, async () => investigate(sampleFailure, await settingsWith({ [FIRST_BYTE]: "1000" }, 30_000), log));

    const requests = of("investigator.provider_request");
    assert.deepEqual(requests.map((request) => [request.request, request.outcome, request.failureCategory, request.retryOf]), [
      [1, "failed", "first_byte_timeout", null],
      [2, "ok", null, 1]
    ]);
    assert.ok(requests[1]?.backoffMs >= 0, "the wait before the resend is recorded");
    assert.equal(requests[1]?.firstByteMs >= 0, true);
    assert.equal(fake.requests.length, 2);

    const { provenance } = investigation;
    assert.equal(provenance.modelCalls, 1, "one model turn...");
    assert.equal(provenance.providerRequests, 2, "...that took two HTTP requests");
    assert.equal(provenance.failedProviderRequests, 1);
    assert.equal(provenance.providerRetries, 1);
    assert.ok((provenance.modelLatencyMs ?? 0) >= 1000, "the stalled request's wait counts towards model latency");
    assert.equal(provenance.model, "qwen3:4b");
    assert.equal(of("investigator.model_failure").length, 0, "Omega never saw a failed turn: the provider hid it");
  });
});

// ---- Workflow retries and provider retries are counted separately ------------------------------------------------------------------

describe("retry accounting across the layers", () => {
  const run = async (runId: string, fake: ReturnType<typeof fakeOllama>, env: Record<string, string> = { [FIRST_BYTE]: "1000" }) =>
    withFetch(fake.fetch, async () => runOrResume({ runId, runsDir, fixturePath: sampleFixture, investigator: await settingsWith(env, 60_000) }));

  it("two first-byte timeouts followed by a success: one failed attempt, three requests, one retry, and an accurate report", { timeout: 120_000 }, async () => {
    const fake = fakeOllama([{ stall: true }, { stall: true }, { final: { prompt_eval_count: 1200, eval_count: 80 } }]);
    const runId = freshRun("ft");
    const result = await run(runId, fake);

    assert.equal(result.status, "succeeded");
    assert.equal(fake.requests.length, 3);
    assert.deepEqual(fake.requests.map((request) => request.aborted), [true, true, false]);

    const records = logOf(runId);
    const byEvent = (name: string) => records.filter((record) => record.event === name);
    // Workflow layer: the attempt failed once and Omega ran it again once.
    assert.equal(byEvent("workflow.step.retrying").length, 1);
    assert.deepEqual(stageCounts(records).investigate_failure, { started: 2, completed: 1 });
    // Provider layer: the first attempt sent two requests (a stall and the resend); the second sent one.
    assert.deepEqual(byEvent("investigator.provider_request").map((record) => [record.request, record.outcome, record.retryOf]), [[1, "failed", null], [2, "failed", 1], [1, "ok", null]]);
    const [attemptFailed] = byEvent("investigator.attempt_failed");
    assert.deepEqual([attemptFailed?.category, attemptFailed?.retryable, attemptFailed?.providerRequests, attemptFailed?.providerRetries], ["first_byte_timeout", true, 2, 1]);

    const history = result.report?.history.investigator;
    assert.equal(history?.workflowAttempts, 2);
    assert.equal(history?.failedAttempts, 1);
    assert.equal(history?.modelTurns, 2, "a failed turn and a response");
    assert.equal(history?.providerRequests, 3);
    assert.equal(history?.failedProviderRequests, 2);
    assert.equal(history?.providerRetries, 1);
    assert.deepEqual(history?.failedRequestsByCause, [{ cause: "first_byte_timeout", count: 2 }]);
    assert.deepEqual(history?.failedAttemptsByCause, [{ cause: "first_byte_timeout", count: 1 }]);
    assert.ok((history?.modelLatencyMs ?? 0) >= 2000, "both stalled requests count towards latency");
    assert.deepEqual([history?.inputTokens, history?.outputTokens], [1200, 80]);

    const markdown = result.report?.markdown ?? "";
    assert.match(markdown, /Investigator model calls across all processes: 2 /);
    assert.match(markdown, /Investigation attempts: 2 \(1 failed: first_byte_timeout ×1\)/);
    assert.match(markdown, /Model server requests: 3 sent, 2 failed \(first_byte_timeout ×2\), 1 sent again after a failure inside the provider/);
    assert.match(markdown, /Total time in model requests, failed ones included: \d+(\.\d)? s/);
    assert.match(markdown, /Tokens in successful responses: 1200 input, 80 generated/);
    assert.match(markdown, /1200 input \+ 80 generated tokens, 1280 tokens in total, 1 provider request, first byte after/);

    // The stored diagnosis describes only the attempt that produced it.
    const stored = JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8")).checkpoint.state.nodes.investigate_failure.content.provenance;
    assert.deepEqual([stored.providerRequests, stored.failedProviderRequests, stored.providerRetries, stored.inputTokens, stored.outputTokens, stored.totalTokens], [1, 0, 0, 1200, 80, 1280]);
  });

  it("holds the nested retries to a handful of requests when the server keeps failing (it used to be a dozen)", { timeout: 120_000 }, async () => {
    const fake = fakeOllama([{ status: 503, json: { error: "overloaded" } }]);
    const runId = freshRun("nested");
    const result = await run(runId, fake, {});

    assert.equal(result.status, "failed");
    // 2 workflow attempts x (1 request + 1 transport retry). The old settings allowed 3 x (1 + 3).
    assert.equal(fake.requests.length, 4);
    const history = summarizeHistory(logOf(runId)).investigator;
    assert.deepEqual([history?.workflowAttempts, history?.failedAttempts, history?.providerRequests, history?.failedProviderRequests, history?.providerRetries], [2, 2, 4, 4, 2]);
    assert.deepEqual(history?.failedRequestsByCause, [{ cause: "server_error", count: 4 }]);
    assert.equal(stageCounts(logOf(runId)).plan_repair?.started, 0, "a failed investigation never reaches the planner");
  });

  it("does not retry what asking again cannot fix: a missing model, a rejected key, a bad request", { timeout: 120_000 }, async () => {
    const cases: [number, string, string, string][] = [
      [404, "model 'qwen3:4b' not found", "INVESTIGATOR_PROVIDER_ERROR", "client_error"],
      [400, "invalid format", "INVESTIGATOR_PROVIDER_ERROR", "client_error"],
      [401, "unauthorized", "INVESTIGATOR_NOT_CONFIGURED", "auth"],
      [403, "forbidden", "INVESTIGATOR_NOT_CONFIGURED", "auth"]
    ];
    for (const [status, error, code, category] of cases) {
      const fake = fakeOllama([{ status, json: { error } }]);
      const runId = freshRun(`perm${status}`);
      const result = await run(runId, fake, {});
      assert.equal(result.status, "failed", String(status));
      assert.match(result.error ?? "", new RegExp(`${code}: \\[${category}\\]`), String(status));
      assert.equal(fake.requests.length, 1, `HTTP ${status} was asked about exactly once`);
      const records = logOf(runId);
      assert.equal(records.filter((record) => record.event === "workflow.step.retrying").length, 0, String(status));
      const attempt = records.find((record) => record.event === "investigator.attempt_failed");
      assert.deepEqual([attempt?.category, attempt?.retryable], [category, false], String(status));
    }
  });
});

// ---- What the telemetry records, and what it never records -------------------------------------------------------------------------

describe("provider request telemetry", () => {
  it("records timings, tokens and the server's own counters for a successful request, and no secrets or prompt text", { timeout: 60_000 }, async () => {
    const fake = fakeOllama([{ delayMs: 150, final: { prompt_eval_count: 3439, eval_count: 266 } }]);
    const { events, log, of } = collect();
    const apiKey = "sk-ollama-secret-123";
    const investigation = await withFetch(fake.fetch, async () => investigate(sampleFailure, await settingsWith({ OLLAMA_API_KEY: apiKey }, 30_000), log));

    assert.equal(fake.requests[0]?.authorization, `Bearer ${apiKey}`, "the key was used for the request");
    const [request] = of("investigator.provider_request");
    assert.equal(request?.outcome, "ok");
    assert.equal(request?.failureCategory, null);
    assert.equal(request?.status, 200);
    assert.equal(request?.provider, "ollama:qwen3:4b");
    assert.equal(request?.model, "qwen3:4b");
    assert.ok(request?.requestBytes > 1000);
    assert.ok(request?.headersMs >= 100 && request?.firstByteMs >= request?.headersMs && request?.totalMs >= request?.firstByteMs);
    assert.deepEqual([request?.inputTokens, request?.outputTokens, request?.totalTokens], [3439, 266, 3705]);
    assert.deepEqual([request?.loadMs, request?.promptEvalMs, request?.evalMs, request?.doneReason], [25, 4000, 5000, "stop"]);
    assert.deepEqual([request?.firstByteTimeoutMs, request?.streamIdleTimeoutMs, request?.attemptDeadlineMs], [300_000, 180_000, 30_000]);

    const [response] = of("investigator.model_response");
    assert.deepEqual([response?.inputTokens, response?.outputTokens, response?.totalTokens, response?.tokens], [3439, 266, 3705, 3705]);
    const [completed] = of("investigator.completed");
    assert.deepEqual([completed?.providerRequests, completed?.failedProviderRequests, completed?.providerRetries], [1, 0, 0]);
    assert.deepEqual([investigation.provenance.inputTokens, investigation.provenance.outputTokens, investigation.provenance.totalTokens], [3439, 266, 3705]);

    const everything = JSON.stringify(events);
    assert.ok(!everything.includes(apiKey) && !everything.toLowerCase().includes("bearer"), "no key or authorization header");
    assert.ok(!everything.includes("TS2345") && !everything.includes("Failure Investigator") && !everything.includes("src/cart/total.ts"), "no log text, prompt text or file names");
    assert.ok(!everything.includes("11434") && !everything.includes("http"), "no URL");
  });

  it("never turns a missing figure into a number: a partial usage report leaves the rest unknown", { timeout: 60_000 }, async () => {
    for (const [final, expected] of [
      [{ prompt_eval_count: 500, eval_count: undefined }, [500, null, null]],
      [{ prompt_eval_count: undefined, eval_count: 40 }, [null, 40, null]],
      [{ prompt_eval_count: undefined, eval_count: undefined }, [null, null, null]]
    ] as const) {
      const fake = fakeOllama([{ final }]);
      const { of, log } = collect();
      const investigation = await withFetch(fake.fetch, async () => investigate(sampleFailure, await settingsWith({}, 30_000), log));
      const [request] = of("investigator.provider_request");
      assert.deepEqual([request?.inputTokens, request?.outputTokens, request?.totalTokens], expected);
      assert.deepEqual([investigation.provenance.inputTokens, investigation.provenance.outputTokens, investigation.provenance.totalTokens], expected);
    }
  });

  it("records an error line inside a stream as a server error rather than a success", { timeout: 60_000 }, async () => {
    const fake = fakeOllama([{ errorLine: "llama runner process has terminated" }]);
    const { of, log } = collect();
    const error = await withFetch(fake.fetch, async () =>
      expectFailure(investigate(sampleFailure, await settingsWith({ OMEGA_MODEL_RETRY: "off" }, 30_000), log), "INVESTIGATOR_PROVIDER_ERROR")
    );
    const [request] = of("investigator.provider_request");
    assert.deepEqual([request?.outcome, request?.failureCategory], ["failed", "server_error"]);
    assert.equal(failureCategoryOf(error), "server_error", "the attempt agrees with what the HTTP layer saw");
    assert.equal(isRetryableInvestigatorFailure(error), true);
  });

  it("records a transient HTTP error and its retry inside the provider, with the wait in between", { timeout: 60_000 }, async () => {
    const fake = fakeOllama([{ status: 503, json: { error: "busy" } }, {}]);
    const { of, log } = collect();
    const investigation = await withFetch(fake.fetch, async () => investigate(sampleFailure, await settingsWith({}, 30_000), log));
    const requests = of("investigator.provider_request");
    assert.deepEqual(requests.map((request) => [request.outcome, request.failureCategory, request.status, request.retryOf]), [["failed", "server_error", 503, null], ["ok", null, 200, 1]]);
    assert.equal(requests[0]?.retryable, true);
    assert.ok(typeof requests[1]?.backoffMs === "number" && requests[1].backoffMs > 0, "the (jittered) backoff before the retry is recorded");
    assert.equal(investigation.provenance.providerRetries, 1);
    assert.equal(investigation.provenance.modelCalls, 1);
  });
});

// ---- Failure categories and token arithmetic --------------------------------------------------------------------------------------

describe("failure categories and the retry policy", () => {
  it("classifies what a failed call threw", () => {
    const stall = (phase: string) => Object.assign(new Error("stalled"), { code: "MODEL_STREAM_STALLED", phase });
    const http = (status: number) => Object.assign(new Error(`Model provider failed: ${status}`), { status });
    const abort = new DOMException("aborted", "AbortError");
    const cases: [unknown, string][] = [
      [stall("first-byte"), "first_byte_timeout"],
      [stall("idle"), "stream_idle_timeout"],
      [new Error("wrapped", { cause: stall("first-byte") }), "first_byte_timeout"],
      [http(401), "auth"],
      [http(403), "auth"],
      [http(404), "client_error"],
      [http(400), "client_error"],
      [http(429), "rate_limited"],
      [http(503), "server_error"],
      [new DOMException("The operation was aborted due to timeout", "TimeoutError"), "call_timeout"],
      [new Error("No API key for openai. Set OPENAI_API_KEY and run again."), "auth"],
      [Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), "network"],
      [abort, "attempt_deadline"],
      [new Error("something nobody anticipated"), "unknown"]
    ];
    for (const [error, expected] of cases) assert.equal(classifyFailure(error), expected, String(error instanceof Error ? error.message : error));
    assert.equal(classifyFailure(new Error("x"), (() => { const c = new AbortController(); c.abort(stall("first-byte")); return c.signal; })()), "first_byte_timeout", "an aborted signal's reason counts");
  });

  it("retries only causes that can clear by themselves", () => {
    const retryable = ["first_byte_timeout", "stream_idle_timeout", "call_timeout", "attempt_deadline", "network", "server_error", "rate_limited", "unknown"] as const;
    const permanent = ["auth", "client_error", "invalid_output", "invalid_evidence", "unsupported_response", "tool_call"] as const;
    for (const category of retryable) assert.equal(isRetryableInvestigatorFailure(investigatorError("INVESTIGATOR_PROVIDER_ERROR", "x", category)), true, category);
    for (const category of permanent) assert.equal(isRetryableInvestigatorFailure(investigatorError("INVESTIGATOR_PROVIDER_ERROR", "x", category)), false, category);
    // The code alone implies a category, so the validators need not name one.
    assert.equal(isRetryableInvestigatorFailure(investigatorError("INVESTIGATOR_INVALID_EVIDENCE", "x")), false);
    assert.equal(isRetryableInvestigatorFailure(investigatorError("INVESTIGATOR_MALFORMED_OUTPUT", "x")), false);
    assert.equal(isRetryableInvestigatorFailure(investigatorError("INVESTIGATOR_UNSUPPORTED_RESPONSE", "x")), false);
    assert.equal(isRetryableInvestigatorFailure(investigatorError("INVESTIGATOR_UNEXPECTED_TOOL_CALL", "x")), false);
    assert.equal(isRetryableInvestigatorFailure(investigatorError("INVESTIGATOR_NOT_CONFIGURED", "x")), false);
    assert.equal(isRetryableInvestigatorFailure(investigatorError("INVESTIGATOR_TIMEOUT", "x")), true);
    // Messages written before categories existed keep their old rule.
    assert.equal(isRetryableInvestigatorFailure(new Error("INVESTIGATOR_PROVIDER_ERROR: 503")), true);
    assert.equal(isRetryableInvestigatorFailure(new Error("INVESTIGATOR_NOT_CONFIGURED: No API key")), false);
    assert.equal(failureCategoryOf(investigatorError("INVESTIGATOR_PROVIDER_ERROR", "x", "network")), "network");
  });

  it("keeps a failure message short even with its category", () => {
    const error = investigatorError("INVESTIGATOR_PROVIDER_ERROR", "x".repeat(5_000), "first_byte_timeout");
    assert.ok(error instanceof StageError && error.message.length < 400);
  });
});

describe("token metrics", () => {
  it("separates input from output and gives a total only when it can be trusted", () => {
    assert.deepEqual(tokenMetrics({ inputTokens: 700, outputTokens: 120, totalTokens: 820 }), { inputTokens: 700, outputTokens: 120, totalTokens: 820 });
    // Omega adds a missing half as zero (it reports total 500 here); a lone prompt count is not a total.
    assert.deepEqual(tokenMetrics({ inputTokens: 500, totalTokens: 500 }), { inputTokens: 500, outputTokens: null, totalTokens: null });
    assert.deepEqual(tokenMetrics({ outputTokens: 40, totalTokens: 40 }), { inputTokens: null, outputTokens: 40, totalTokens: null });
    assert.deepEqual(tokenMetrics({ totalTokens: 900 }), { inputTokens: null, outputTokens: null, totalTokens: 900 }, "a provider that reports only a total keeps it, as a total");
    assert.deepEqual(tokenMetrics(undefined), { inputTokens: null, outputTokens: null, totalTokens: null });
    assert.deepEqual(tokenMetrics({ inputTokens: -1, outputTokens: 1.5, totalTokens: Number.NaN }), { inputTokens: null, outputTokens: null, totalTokens: null });
  });

  it("sums across responses, and one that did not report makes the sum unknown instead of low", () => {
    const full = tokenMetrics({ inputTokens: 100, outputTokens: 10 });
    assert.deepEqual(sumTokens([full, full]), { inputTokens: 200, outputTokens: 20, totalTokens: 220 });
    assert.deepEqual(sumTokens([full, tokenMetrics({ inputTokens: 50 })]), { inputTokens: 150, outputTokens: null, totalTokens: null });
    assert.deepEqual(sumTokens([]), { inputTokens: null, outputTokens: null, totalTokens: null });
  });
});

// ---- Counting across processes, and the report -----------------------------------------------------------------------------------------

describe("run history and the morning report", () => {
  const record = (event: string, data: Record<string, unknown> = {}): LogRecord => ({ ts: "2026-12-21T00:00:00.000Z", pid: 1, runId: "r", event, ...data });
  const request = (outcome: string, category: string | null, totalMs: number, retryOf: number | null = null): LogRecord =>
    record("investigator.provider_request", { outcome, failureCategory: category, totalMs, retryOf });

  it("counts attempts, model turns, requests, retries, latency and tokens separately across processes", () => {
    const history = summarizeHistory([
      record("process.started", { mode: "fresh" }),
      record("stage.started", { stage: "investigate_failure" }),
      request("failed", "first_byte_timeout", 60_000),
      request("failed", "first_byte_timeout", 60_000, 1),
      record("investigator.model_failure", { turn: 0 }),
      record("investigator.attempt_failed", { category: "first_byte_timeout" }),
      record("stage.failed", { stage: "investigate_failure" }),
      record("stage.started", { stage: "investigate_failure" }),
      record("process.started", { mode: "resumed" }),
      record("stage.started", { stage: "investigate_failure" }),
      request("ok", null, 90_000),
      record("investigator.model_response", { turn: 0, inputTokens: 3439, outputTokens: 266 }),
      record("stage.completed", { stage: "investigate_failure" })
    ]);
    assert.equal(history.processes, 2);
    assert.equal(history.resumes, 1);
    assert.equal(history.investigatorModelCalls, 2);
    assert.deepEqual(history.investigator, {
      workflowAttempts: 3,
      failedAttempts: 1,
      modelTurns: 2,
      providerRequests: 3,
      failedProviderRequests: 2,
      providerRetries: 1,
      modelLatencyMs: 210_000,
      inputTokens: 3439,
      outputTokens: 266,
      failedRequestsByCause: [{ cause: "first_byte_timeout", count: 2 }],
      failedAttemptsByCause: [{ cause: "first_byte_timeout", count: 1 }]
    });
  });

  it("leaves provider figures unknown for scripted replies, and token sums unknown when any response did not report", () => {
    const scripted = summarizeHistory([record("stage.started", { stage: "investigate_failure" }), record("investigator.model_response", { turn: 0, tokens: null }), record("stage.completed", { stage: "investigate_failure" })]);
    assert.deepEqual([scripted.investigator?.providerRequests, scripted.investigator?.modelLatencyMs, scripted.investigator?.inputTokens], [null, null, null]);
    const mixed = summarizeHistory([
      record("investigator.model_response", { inputTokens: 10, outputTokens: 1 }),
      record("investigator.model_response", { inputTokens: 10, outputTokens: null })
    ]);
    assert.deepEqual([mixed.investigator?.inputTokens, mixed.investigator?.outputTokens], [20, null]);
    // Logs written before these fields existed still summarise.
    assert.equal(summarizeHistory([record("investigator.model_response", { tokens: 8130 })]).investigator?.inputTokens, null);
  });

  const reportFor = (provenance: Partial<ReturnType<typeof investigationOf>["provenance"]>, history = { processes: 1, resumes: 0, reexecutedStages: [] as string[], investigatorModelCalls: 1 } as Parameters<typeof buildMorningReport>[0]["history"]) => {
    const investigation = investigationOf({ provenance: { ...investigationOf().provenance, ...provenance } });
    const plan = planRepair(sampleFailure, investigation);
    return buildMorningReport({ runId: "r", failure: sampleFailure, investigation, plan, verification: verifyPlan(sampleFailure, investigation, plan), history, markdownPath: "x.md", now: new Date("2026-12-21T00:00:00Z") }).markdown;
  };

  it("labels each token figure for what it is, and omits what is unknown", () => {
    const live = { providerKind: "live" as const, provider: "ollama:qwen3:4b", model: "qwen3:4b" };
    assert.match(reportFor({ ...live, inputTokens: 3439, outputTokens: 266, totalTokens: 3705, providerRequests: 3, failedProviderRequests: 2, firstByteMs: 131_600 }), /3439 input \+ 266 generated tokens, 3705 tokens in total, 3 provider requests \(2 failed\), first byte after 132 s/);
    const onlyInput = reportFor({ ...live, inputTokens: 500, outputTokens: null, totalTokens: null });
    assert.match(onlyInput, /500 input tokens/);
    assert.doesNotMatch(onlyInput, /generated tokens|tokens in total/);
    assert.match(reportFor({ ...live, totalTokens: 812 }), /812 tokens in total/);
    const unknown = reportFor({ ...live });
    assert.doesNotMatch(unknown, /tokens|provider request|first byte/);
  });

  it("shows no model-server lines for scripted replies and no invented counts", () => {
    const markdown = reportFor({});
    assert.match(markdown, /Investigator model calls across all processes: 1 /);
    assert.doesNotMatch(markdown, /Model server requests|Total time in model requests|Tokens in successful responses/);
  });
});

describe("terminal progress", () => {
  it("describes each request with its numbers and cause, and never with prompt text", () => {
    assert.deepEqual(describeInvestigatorProgress("investigator.started", { attemptDeadlineMs: 600_000, modelSettings: { firstByteTimeoutMs: 300_000, streamIdleTimeoutMs: 180_000 }, warnings: ["the deadline is short"] }), [
      "Investigator started (attempt deadline 600 s; model limits: first byte 300 s, stream idle 180 s).",
      "warning: the deadline is short"
    ]);
    assert.deepEqual(describeInvestigatorProgress("investigator.provider_request", { request: 2, outcome: "failed", failureCategory: "first_byte_timeout", retryable: true, totalMs: 300_000, retryOf: 1, backoffMs: 800 }), [
      "Model request 2 failed after 300 s: first_byte_timeout (may clear, so it can be retried), sent again after request 1 failed (waited 0.8 s)."
    ]);
    assert.deepEqual(describeInvestigatorProgress("investigator.provider_request", { request: 3, outcome: "ok", totalMs: 41_200, firstByteMs: 38_500, inputTokens: 3439, outputTokens: 266 }), [
      "Model request 3 succeeded in 41 s, first byte after 39 s; 3439 input + 266 generated tokens."
    ]);
    assert.deepEqual(describeInvestigatorProgress("investigator.attempt_failed", { category: "client_error", retryable: false }), ["Investigation attempt failed: client_error (not retryable)."]);
    assert.deepEqual(describeInvestigatorProgress("stage.started"), []);
  });
});

// ---- The prompt is smaller, and evidence is still checked against exactly what the model saw -----------------------------------------

describe("prompt size", () => {
  const group = (name: string, body: string[]): string[] => [`##[group]${name}`, ...body, "##[endgroup]"];
  const runnerLog = (): string[] => [
    "Current runner version: '2.338.2'",
    ...group("Runner Image Provisioner", ["Hosted Compute Agent", "Version: 20261207.648", "Commit: 28fb6ac5947595b6550f32bd231881ac121b6eb5"]),
    ...group("Operating System", ["Ubuntu", "26.04.1", "LTS"]),
    ...group("GITHUB_TOKEN Permissions", ["Contents: read", "Metadata: read"]),
    ...group("Run actions/checkout@v4", ["with:", "  fetch-depth: 1", "Syncing repository: acme/widgets"]),
    ...group("Run npm ci", ["npm ci --no-audit", "Error: connect ECONNREFUSED 127.0.0.1:4873"]),
    "added 144 packages in 2s",
    ...group("Run npm run typecheck", ["npm run typecheck", "shell: /usr/bin/bash -e {0}", "env:", "  FORCE_COLOR: 0"]),
    "",
    "> widgets@1.0.0 typecheck",
    "src/pricing/rates.ts(74,19): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
    "  Type 'string' is not assignable to type 'number'.",
    "##[error]Process completed with exit code 2.",
    "Post job cleanup.",
    "[command]/usr/bin/git version",
    "git version 2.56.1",
    "##[warning]Node.js 20 is deprecated.",
    "Cleaning up orphan processes"
  ];
  const at = (log: string[], text: string): number => log.findIndex((line) => line.includes(text)) + 1;

  it("strips CSI and BEL-terminated OSC sequences without changing incomplete sequences", () => {
    assert.equal(cleanLogLine("a\u001b[31mred\u001b[0m b\u001b]0;title\u0007c"), "ared bc");
    assert.equal(cleanLogLine("a\u001b]unfinished\u001b[31mred"), "a]unfinishedred");
    assert.equal(cleanLogLine("\u001b[31\u001b]title\u0007m"), "[31m");
    assert.ok(cleanLogLine("\u001b]".repeat(20_000)).length <= 400);
  });

  it("leaves out routine runner output, keeps every step header, and reports what it left out", () => {
    const log = runnerLog();
    const presented = presentLog(log);
    const shown = presented.lines.map((entry) => entry.text);
    assert.ok(presented.lines.length < log.length / 2, `${presented.lines.length} of ${log.length} lines shown`);
    for (const kept of ["##[group]Runner Image Provisioner", "##[group]Run npm run typecheck", "src/pricing/rates.ts(74,19): error TS2345", "##[error]Process completed with exit code 2.", "Post job cleanup.", "##[warning]Node.js 20 is deprecated."]) {
      assert.ok(shown.some((line) => line.includes(kept)), `${kept} is shown`);
    }
    for (const dropped of ["Hosted Compute Agent", "shell: /usr/bin/bash", "[command]/usr/bin/git version", "Cleaning up orphan processes", "Contents: read"]) {
      assert.ok(!shown.some((line) => line.includes(dropped)), `${dropped} is left out`);
    }
    const leftOut = new Set(presented.collapsed.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, index) => from + index)));
    assert.ok(leftOut.has(at(log, "Hosted Compute Agent")) && !leftOut.has(at(log, "error TS2345")));
    assert.equal(leftOut.size + presented.lines.length, log.length, "every line is either shown or reported as left out");
    assert.equal(presented.omittedBefore, 0);
  });

  it("never collapses anything that might be the problem: a group with an error in it, an unclosed group, a warning after the job", () => {
    const log = runnerLog();
    const shown = presentLog(log).lines.map((entry) => entry.text);
    assert.ok(shown.includes("Error: connect ECONNREFUSED 127.0.0.1:4873"), "the failing group is shown whole");
    assert.ok(shown.includes("npm ci --no-audit"));
    const unclosed = presentLog(["##[group]Run npm test", "line a", "line b"]);
    assert.deepEqual(unclosed.lines.map((entry) => entry.text), ["##[group]Run npm test", "line a", "line b"]);
    assert.deepEqual(unclosed.collapsed, []);
  });

  it("checks evidence against exactly what the model saw: a left-out line cannot be cited, and verification agrees", () => {
    const log = runnerLog();
    const failure = failureWith(log, ["src/pricing/rates.ts"]);
    const errorLine = at(log, "error TS2345");
    const good = diagnosis({ evidence: [{ line: errorLine, quote: "error TS2345" }], suspectedFiles: ["src/pricing/rates.ts"] }) as Parameters<typeof validateDiagnosis>[0];
    const validated = validateDiagnosis(good, failure);
    assert.equal(validated.evidence[0]?.line, errorLine);

    const hidden = diagnosis({ evidence: [{ line: at(log, "Hosted Compute Agent"), quote: "Hosted Compute Agent" }], suspectedFiles: [] }) as Parameters<typeof validateDiagnosis>[0];
    assert.throws(() => validateDiagnosis(hidden, failure), (error: unknown) => error instanceof StageError && error.code === "INVESTIGATOR_INVALID_EVIDENCE" && /not one of the supplied log lines/.test(error.message));
    assert.deepEqual(findEvidenceProblems(failure, validated.evidence, ["src/pricing/rates.ts"]), []);
    assert.equal(findEvidenceProblems(failure, [{ line: at(log, "Hosted Compute Agent"), text: "Hosted Compute Agent" }], []).length, 1);

    const investigation = investigationOf({ evidence: validated.evidence, suspectedFiles: ["src/pricing/rates.ts"] });
    const plan = planRepair(failure, investigation);
    assert.equal(verifyPlan(failure, investigation, plan).checks.find((check) => check.name === "evidence-matches-log")?.passed, true);
  });

  it("keeps the log to a character budget from the tail, always showing the last line", () => {
    const log = Array.from({ length: 400 }, (_, index) => `${"x".repeat(97)}${String(index).padStart(3, "0")}`);
    const presented = presentLog(log);
    const chars = presented.lines.reduce((sum, entry) => sum + entry.text.length, 0);
    assert.ok(chars <= MAX_LOG_CHARS && chars > MAX_LOG_CHARS - 200, `${chars} characters`);
    assert.equal(presented.lines.at(-1)?.line, 400);
    assert.equal(presented.omittedBefore, (presented.lines[0]?.line ?? 0) - 1);
    assert.equal(presented.lines.length, Math.floor(MAX_LOG_CHARS / 100));
  });

  it("writes the log compactly, one entry per line, as valid JSON that cannot imitate the document markers", () => {
    const log = [...runnerLog(), "text with <<<CI_FAILURE_DATA_END>>> and \"quotes\" and a \\ backslash"];
    const failure = failureWith(log, ["src/pricing/rates.ts"]);
    const document = buildUntrustedDocument(failure);
    const parsed = JSON.parse(document);
    const presented = presentLog(log);
    assert.deepEqual(parsed.failedJob.log, presented.lines);
    assert.deepEqual(parsed.failedJob.logLinesLeftOutAsRoutineRunnerOutput, presented.collapsed);
    assert.ok(!document.includes("<<<"), "angle brackets are escaped");
    const entryLines = document.split("\n").filter((line) => line.startsWith('  {"line":'));
    assert.equal(entryLines.length, presented.lines.length, "each entry is one line");
    const pretty = JSON.stringify(presented.lines, null, 1).length;
    const compact = presented.lines.map((entry) => JSON.stringify(entry)).join(",\n  ").length;
    assert.ok(compact < pretty * 0.9, `compact ${compact} vs pretty ${pretty}`);
    assert.deepEqual(Object.keys(parsed).sort(), ["failedJob", "filesChangedByPullRequest", "filesChangedSource", "pullRequest", "repository", "workflow"]);
  });
});
