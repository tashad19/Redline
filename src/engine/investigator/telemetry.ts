import { categoryFromHttpStatus, classifyFailure, isTransientCategory, type FailureCategory } from "./failure.ts";

export { FAILURE_CATEGORIES, categoryFromHttpStatus, classifyFailure, isTransientCategory, type FailureCategory } from "./failure.ts";

// ---- Token metrics ---------------------------------------------------------------------------------------------------

export type TokenMetrics = { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null };

const count = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

/**
 * Separates what a provider reported. `inputTokens` is the prompt the model read, `outputTokens` what it generated.
 * A total is given only when it is trustworthy: input + output when both are known, or the provider's own total when it
 * reports no split. Omega adds a missing half as zero, so a lone prompt count would otherwise pass as a "total".
 */
export function tokenMetrics(usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined): TokenMetrics {
  const inputTokens = count(usage?.inputTokens);
  const outputTokens = count(usage?.outputTokens);
  let totalTokens: number | null = null;
  if (inputTokens !== null && outputTokens !== null) totalTokens = inputTokens + outputTokens;
  else if (inputTokens === null && outputTokens === null) totalTokens = count(usage?.totalTokens);
  return { inputTokens, outputTokens, totalTokens };
}

/** Adds one field across responses; a response that did not report it makes the sum unknown rather than low. */
export function sumTokens(parts: readonly TokenMetrics[]): TokenMetrics {
  const add = (pick: (metrics: TokenMetrics) => number | null): number | null => {
    if (parts.length === 0) return null;
    let sum = 0;
    for (const part of parts) {
      const value = pick(part);
      if (value === null) return null;
      sum += value;
    }
    return sum;
  };
  return { inputTokens: add((p) => p.inputTokens), outputTokens: add((p) => p.outputTokens), totalTokens: add((p) => p.totalTokens) };
}

// ---- Provider request telemetry ---------------------------------------------------------------------------------------

/** What the telemetry knows about the provider's limits, so a request that timed out says which limit it hit. */
export type RequestContext = {
  provider: string;
  model: string;
  firstByteTimeoutMs: number | null;
  streamIdleTimeoutMs: number | null;
  attemptDeadlineMs: number;
};

/**
 * One HTTP request to the model server. Omega's provider may send several for one model turn (it resends a stalled stream
 * and retries some transport errors), and none of those resends is visible to the workflow. This event is how they become
 * visible. It carries no prompt, no header, no URL and no response text.
 */
export type ProviderRequestEvent = RequestContext & {
  /** 1-based within one investigation attempt. */
  request: number;
  startedAt: string;
  outcome: "ok" | "failed";
  failureCategory: FailureCategory | null;
  /** Whether the failure is of a kind that may clear by itself (the reason this request was, or was not, sent again). */
  retryable: boolean | null;
  /** The earlier request of this attempt that failed and caused this one to be sent, and how long it waited first. */
  retryOf: number | null;
  backoffMs: number | null;
  status: number | null;
  requestBytes: number | null;
  /** Time to the response headers, to the first byte of the answer body, and until the request ended. */
  headersMs: number | null;
  firstByteMs: number | null;
  totalMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  /** The server's own timings: loading the model, reading the prompt, generating the answer. */
  loadMs: number | null;
  promptEvalMs: number | null;
  evalMs: number | null;
  doneReason: string | null;
};

type Listener = (event: ProviderRequestEvent) => void;

/**
 * Collects the requests of the investigation that is currently running. The investigator subscribes for the length of one
 * attempt; requests are numbered from 1 per subscription, and a request sent right after a failed one is marked as its retry.
 */
export class TelemetryHub {
  readonly #listeners = new Set<Listener>();
  #session: { count: number; lastFailed: { request: number; endedAt: number } | null } | undefined;

  subscribe(listener: Listener): () => void {
    this.#session = { count: 0, lastFailed: null };
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) this.#session = undefined;
    };
  }

  get active(): boolean {
    return this.#session !== undefined;
  }

  /** @internal Starts the record of one HTTP request. */
  begin(context: RequestContext, requestBytes: number | null): RequestRecord {
    const session = this.#session;
    const request = session === undefined ? 0 : (session.count += 1);
    const startedMs = Date.now();
    const retryOf = session?.lastFailed ?? null;
    const base = { ...context, request, startedAt: new Date(startedMs).toISOString(), requestBytes, retryOf: retryOf?.request ?? null, backoffMs: retryOf === null ? null : Math.max(0, startedMs - retryOf.endedAt) };
    let headersMs: number | null = null;
    let firstByteMs: number | null = null;
    let status: number | null = null;
    let ended = false;

    const end = (outcome: "ok" | "failed", extra: Partial<ProviderRequestEvent>): void => {
      if (ended) return;
      ended = true;
      const now = Date.now();
      const category = outcome === "failed" ? (extra.failureCategory ?? "unknown") : null;
      if (session !== undefined) session.lastFailed = outcome === "failed" ? { request, endedAt: now } : null;
      const event: ProviderRequestEvent = {
        ...base,
        outcome,
        failureCategory: category,
        retryable: category === null ? null : isTransientCategory(category),
        status,
        headersMs,
        firstByteMs,
        totalMs: now - startedMs,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        loadMs: null,
        promptEvalMs: null,
        evalMs: null,
        doneReason: null,
        ...extra
      };
      for (const listener of [...this.#listeners]) {
        try {
          listener(event);
        } catch {
          // Telemetry must never break a model call.
        }
      }
    };

    return {
      headers: (value) => {
        status = value;
        headersMs ??= Date.now() - startedMs;
      },
      firstByte: () => {
        firstByteMs ??= Date.now() - startedMs;
      },
      ok: (extra) => end("ok", extra),
      fail: (category, extra = {}) => end("failed", { ...extra, failureCategory: category })
    };
  }
}

export type RequestRecord = {
  headers(status: number): void;
  firstByte(): void;
  ok(extra: Partial<ProviderRequestEvent>): void;
  fail(category: FailureCategory, extra?: Partial<ProviderRequestEvent>): void;
};

const ms = (nanoseconds: unknown): number | null => (typeof nanoseconds === "number" && Number.isFinite(nanoseconds) && nanoseconds >= 0 ? Math.round(nanoseconds / 1e6) : null);

/** Ollama ends a streamed answer with one line that carries the counts and timings; read it from the end of the body. */
export function parseOllamaFinalLine(tail: string): Partial<ProviderRequestEvent> & { streamError?: true } {
  const lines = tail.split("\n").filter((line) => line.trim() !== "");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(lines[index] as string) as Record<string, unknown>;
    } catch {
      continue; // a line cut by the tail window
    }
    if (typeof parsed.error === "string") return { streamError: true };
    if (parsed.done !== true) continue;
    const tokens = tokenMetrics({
      ...(count(parsed.prompt_eval_count) === null ? {} : { inputTokens: count(parsed.prompt_eval_count) as number }),
      ...(count(parsed.eval_count) === null ? {} : { outputTokens: count(parsed.eval_count) as number })
    });
    return {
      ...tokens,
      loadMs: ms(parsed.load_duration),
      promptEvalMs: ms(parsed.prompt_eval_duration),
      evalMs: ms(parsed.eval_duration),
      doneReason: typeof parsed.done_reason === "string" ? parsed.done_reason : null
    };
  }
  return {};
}

const TAIL_CHARS = 4_096;

function observeBody(body: ReadableStream<Uint8Array>, record: RequestRecord, signal: AbortSignal | null | undefined): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          const final = parseOllamaFinalLine(tail);
          if (final.streamError === true) record.fail("server_error");
          else record.ok(final);
          controller.close();
          return;
        }
        record.firstByte();
        const text = decoder.decode(value, { stream: true });
        tail = (tail + text).slice(-TAIL_CHARS);
        // Ollama's closing line carries the counts. Record the request as soon as it passes, in case the reader stops there
        // without draining the stream to its end.
        if (/"done"\s*:\s*true/.test(text)) {
          const final = parseOllamaFinalLine(tail);
          if (final.streamError === true) record.fail("server_error");
          else record.ok(final);
        }
        controller.enqueue(value);
      } catch (error) {
        record.fail(classifyFailure(error, signal));
        controller.error(error);
      }
    },
    async cancel(reason) {
      record.fail(classifyFailure(reason, signal));
      await reader.cancel(reason).catch(() => undefined);
    }
  });
}

/**
 * Wraps the provider's `fetch` so each request it makes is recorded exactly once, whether it succeeded, was refused, stalled
 * or was cancelled. The response is passed through unchanged; only its timing and Ollama's closing counts are read.
 */
export function instrumentFetch(base: typeof fetch, hub: TelemetryHub, context: RequestContext): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const record = hub.begin(context, typeof init?.body === "string" ? Buffer.byteLength(init.body) : null);
    let response: Response;
    try {
      response = await base(input, init);
    } catch (error) {
      record.fail(classifyFailure(error, init?.signal));
      throw error;
    }
    record.headers(response.status);
    if (!response.ok) {
      record.fail(categoryFromHttpStatus(response.status));
      return response;
    }
    if (response.body === null) {
      record.ok({});
      return response;
    }
    return new Response(observeBody(response.body, record, init?.signal), { status: response.status, statusText: response.statusText, headers: response.headers });
  }) as typeof fetch;
}
