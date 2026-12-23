import type { SonarErrorCode } from "./types.ts";

/** SonarQube Cloud's EU Web API (v1) host. Other regions are `https://sonarqube.us` and `https://sonarqube.au`. */
export const DEFAULT_SONAR_HOST = "https://sonarcloud.io";
const MAX_ERROR_BODY_CHARS = 2_000;
const MAX_BODY_CHARS = 8_000_000;
const MAX_MESSAGE_CHARS = 200;

/** A SonarQube call that failed. `retryable` means it may succeed later (outage, timeout, rate limit); `false` needs a human. */
export class SonarApiError extends Error {
  readonly code: SonarErrorCode;
  readonly status: number | null;
  readonly retryable: boolean;

  constructor(code: SonarErrorCode, message: string, details: { status?: number | null; retryable: boolean }) {
    super(message);
    this.name = "SonarApiError";
    this.code = code;
    this.status = details.status ?? null;
    this.retryable = details.retryable;
  }
}

/** One HTTP attempt, for the audit log. It never carries a query string, a header or a body. */
export type SonarRequestEvent = { method: "GET"; target: string; status: number | null; attempt: number; outcome: "ok" | "retry" | "error" };

export type SonarClientOptions = {
  token: string;
  /** Defaults to https://sonarcloud.io. Plain http is accepted only for a loopback address, so the token never travels in clear text. */
  host?: string;
  fetch?: typeof fetch;
  /** Deadline for one HTTP attempt, in milliseconds. */
  requestTimeoutMs?: number;
  /** Retries after the first attempt for a transient failure. */
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  /** A rate limit that asks for a longer wait than this is reported to the caller instead of waited out. */
  maxRateLimitWaitMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  observer?: (event: SonarRequestEvent) => void;
  /** Aborting it stops every call of this client, including a wait between retries. */
  signal?: AbortSignal;
};

const DEFAULTS = { requestTimeoutMs: 15_000, maxRetries: 3, retryBaseDelayMs: 500, retryMaxDelayMs: 8_000, maxRateLimitWaitMs: 30_000 } as const;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true }
    );
  });
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

/** `Retry-After` is either a number of seconds or an HTTP date; anything else is ignored. */
function retryAfterMs(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

/**
 * A read-only SonarQube Web API (v1) client. It can only issue GET requests, so a bug elsewhere cannot change a project, a
 * setting or a quality gate. It authenticates with `Authorization: Bearer <token>`, sends the token only to the configured
 * host, and never follows a redirect (a redirect could carry the token to another origin).
 */
export class SonarClient {
  readonly host: string;
  readonly #options: SonarClientOptions;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: SonarClientOptions) {
    const token = options.token;
    if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) {
      throw new SonarApiError("SONAR_NOT_CONFIGURED", "the SonarQube token is empty or contains spaces or control characters", { retryable: false });
    }
    let url: URL;
    try {
      url = new URL(options.host ?? DEFAULT_SONAR_HOST);
    } catch {
      throw new SonarApiError("SONAR_NOT_CONFIGURED", "SONAR_HOST_URL is not a valid URL", { retryable: false });
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
      throw new SonarApiError("SONAR_NOT_CONFIGURED", "SONAR_HOST_URL must be https (http is allowed only for localhost)", { retryable: false });
    }
    if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || (url.pathname !== "" && !/^\/+$/.test(url.pathname))) {
      throw new SonarApiError("SONAR_NOT_CONFIGURED", "SONAR_HOST_URL must be a bare host such as https://sonarcloud.io, without credentials, a path, a query or a fragment", { retryable: false });
    }
    this.#options = options;
    this.#token = token;
    this.host = url.origin;
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  /** A client with the same configuration and its own audit observer and/or abort signal (combined with any signal it already has). */
  scoped(overrides: { observer?: (event: SonarRequestEvent) => void; signal?: AbortSignal }): SonarClient {
    const parent = this.#options.signal;
    const signal = parent !== undefined && overrides.signal !== undefined ? AbortSignal.any([parent, overrides.signal]) : (overrides.signal ?? parent);
    return new SonarClient({
      ...this.#options,
      ...(overrides.observer === undefined ? {} : { observer: overrides.observer }),
      ...(signal === undefined ? {} : { signal })
    });
  }

  #setting<K extends keyof typeof DEFAULTS>(name: K): number {
    return this.#options[name] ?? DEFAULTS[name];
  }

  /** Text for logs and errors with the token removed, in case a server echoes it. */
  redact(text: string): string {
    return text.split(this.#token).join("***");
  }

  #backoff(retries: number): number {
    const exponential = Math.min(this.#setting("retryMaxDelayMs"), this.#setting("retryBaseDelayMs") * 2 ** retries);
    return Math.round(exponential * (0.5 + Math.random() / 2));
  }

  #cancelled(): SonarApiError | undefined {
    return this.#options.signal?.aborted
      ? new SonarApiError("SONAR_TIMEOUT", "the SonarQube request was cancelled because its deadline passed", { retryable: false })
      : undefined;
  }

  #transportError(error: unknown, path: string): SonarApiError {
    const cancelled = this.#cancelled();
    if (cancelled) return cancelled;
    const name = (error as { name?: unknown } | null)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      return new SonarApiError("SONAR_TIMEOUT", `SonarQube did not answer ${path} in time`, { retryable: true });
    }
    const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
    return new SonarApiError("SONAR_NETWORK_ERROR", `cannot reach SonarQube for ${path}${typeof cause === "string" ? ` (${cause})` : ""}`, { retryable: true });
  }

  async #statusError(response: Response, path: string): Promise<{ error: SonarApiError; waitMs: number | null }> {
    const status = response.status;
    let detail = "";
    try {
      const text = (await response.text()).slice(0, MAX_ERROR_BODY_CHARS);
      const first = (JSON.parse(text) as { errors?: { msg?: unknown }[] } | null)?.errors?.[0]?.msg;
      detail = typeof first === "string" ? first : "";
    } catch {
      // A body that is not JSON carries nothing worth reporting.
    }
    const safe = this.redact(detail).replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, MAX_MESSAGE_CHARS);
    const fail = (code: SonarErrorCode, message: string, retryable: boolean, waitMs: number | null = null) => ({
      error: new SonarApiError(code, message, { status, retryable }),
      waitMs
    });

    if (status === 429) return fail("SONAR_RATE_LIMITED", "SonarQube rate limit reached (HTTP 429)", true, retryAfterMs(response.headers.get("retry-after")));
    if (status === 401) return fail("SONAR_UNAUTHORIZED", "SonarQube rejected the token (HTTP 401): check that SONAR_TOKEN is valid and has not expired", false);
    if (status === 403) {
      return fail("SONAR_FORBIDDEN", `SonarQube refused ${path} (HTTP 403${safe ? `: ${safe}` : ""}): the token needs Browse permission on the project`, false);
    }
    if (status === 404) return fail("SONAR_NOT_FOUND", `SonarQube returned 404 for ${path}: it does not exist, or the token cannot see it`, false);
    if (status >= 500 && status <= 504) return fail("SONAR_SERVER_ERROR", `SonarQube failed with HTTP ${status} for ${path}`, true);
    return fail("SONAR_REQUEST_REJECTED", `SonarQube answered HTTP ${status} for ${path}${safe ? `: ${safe}` : ""}`, false);
  }

  async #wait(ms: number): Promise<void> {
    try {
      await this.#sleep(ms, this.#options.signal);
    } catch {
      throw this.#cancelled() ?? new SonarApiError("SONAR_TIMEOUT", "the wait between SonarQube retries was interrupted", { retryable: false });
    }
  }

  #observe(path: string, status: number | null, attempt: number, outcome: SonarRequestEvent["outcome"]): void {
    this.#options.observer?.({ method: "GET", target: path, status, attempt, outcome });
  }

  /** One logical GET of `/api/...` that returns parsed JSON. Transient failures are retried within the configured bounds. */
  async getJson(path: string, query: Record<string, string | number | boolean> = {}): Promise<unknown> {
    if (!path.startsWith("/api/")) throw new TypeError("a SonarQube API path must start with /api/");
    const url = new URL(`${this.host}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));

    for (let attempt = 1, retries = 0; ; attempt += 1) {
      const cancelled = this.#cancelled();
      if (cancelled) throw cancelled;
      const timeout = AbortSignal.timeout(this.#setting("requestTimeoutMs"));
      const signal = this.#options.signal === undefined ? timeout : AbortSignal.any([timeout, this.#options.signal]);
      let response: Response;
      try {
        response = await this.#fetch(url, {
          method: "GET",
          redirect: "manual",
          headers: { accept: "application/json", authorization: `Bearer ${this.#token}`, "user-agent": "redline-sonar-intelligence" },
          signal
        });
      } catch (error) {
        const failure = this.#transportError(error, path);
        const retry = failure.retryable && retries < this.#setting("maxRetries");
        this.#observe(path, null, attempt, retry ? "retry" : "error");
        if (!retry) throw failure;
        await this.#wait(this.#backoff(retries));
        retries += 1;
        continue;
      }

      if (response.ok) {
        this.#observe(path, response.status, attempt, "ok");
        return this.#json(response, path);
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        this.#observe(path, response.status, attempt, "error");
        throw new SonarApiError("SONAR_BAD_RESPONSE", `SonarQube redirected ${path}; Redline does not follow redirects with a token (check SONAR_HOST_URL)`, { status: response.status, retryable: false });
      }

      const { error, waitMs } = await this.#statusError(response, path);
      const withinWait = error.code !== "SONAR_RATE_LIMITED" || waitMs === null || waitMs <= this.#setting("maxRateLimitWaitMs");
      const retry = error.retryable && retries < this.#setting("maxRetries") && withinWait;
      this.#observe(path, response.status, attempt, retry ? "retry" : "error");
      if (!retry) throw error;
      await this.#wait(waitMs ?? this.#backoff(retries));
      retries += 1;
    }
  }

  async #json(response: Response, path: string): Promise<unknown> {
    try {
      const text = await response.text();
      if (text.length > MAX_BODY_CHARS) throw new RangeError("body too large");
      return JSON.parse(text);
    } catch (error) {
      throw this.#cancelled() ?? new SonarApiError("SONAR_BAD_RESPONSE", `SonarQube sent a body for ${path} that is not valid JSON${error instanceof RangeError ? " (too large)" : ""}`, { retryable: true });
    }
  }
}
