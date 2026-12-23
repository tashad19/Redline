import type { GitHubErrorCode } from "../engine/errors.ts";

export const DEFAULT_API_URL = "https://api.github.com";
const API_VERSION = "2022-11-28";
const JSON_ACCEPT = "application/vnd.github+json";
const MAX_REDIRECTS = 3;
const MAX_ERROR_BODY_CHARS = 2_000;
const MAX_MESSAGE_CHARS = 200;

/** A GitHub call that failed. `retryable` means it may succeed later (outage, timeout, rate limit); `false` needs a human. */
export class GitHubApiError extends Error {
  readonly code: GitHubErrorCode;
  readonly status: number | null;
  readonly retryable: boolean;
  /** When a rate limit resets, if GitHub said. */
  readonly resetAt: Date | null;

  constructor(code: GitHubErrorCode, message: string, details: { status?: number | null; retryable: boolean; resetAt?: Date | null }) {
    super(message);
    this.name = "GitHubApiError";
    this.code = code;
    this.status = details.status ?? null;
    this.retryable = details.retryable;
    this.resetAt = details.resetAt ?? null;
  }
}

/** One HTTP attempt, for the audit log. Never carries a URL query, a header or a body: signed log URLs contain credentials. */
export type GitHubRequestEvent = {
  method: "GET";
  /** The API path, or only the origin when GitHub redirected a log download to its storage. */
  target: string;
  status: number | null;
  attempt: number;
  rateLimitRemaining: number | null;
  outcome: "ok" | "retry" | "error";
};

export type GitHubClientOptions = {
  token: string;
  /** Defaults to https://api.github.com. Plain http is accepted only for a loopback address, so the token never travels in clear text. */
  apiUrl?: string;
  fetch?: typeof fetch;
  /** Deadline for one HTTP attempt, in milliseconds. */
  requestTimeoutMs?: number;
  /** Retries after the first attempt for a transient failure. */
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  /** A rate limit that resets later than this is reported to the caller instead of waited out. */
  maxRateLimitWaitMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  observer?: (event: GitHubRequestEvent) => void;
  /** Aborting it stops every call of this client, including a wait between retries. */
  signal?: AbortSignal;
};

const DEFAULTS = {
  requestTimeoutMs: 20_000,
  maxRetries: 3,
  retryBaseDelayMs: 500,
  retryMaxDelayMs: 8_000,
  maxRateLimitWaitMs: 60_000
} as const;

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

function number(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** `Retry-After` is either a number of seconds or an HTTP date. */
function retryAfterMs(value: string | null, now: number): number | null {
  if (value === null) return null;
  const seconds = number(value);
  if (seconds !== null) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export function parseNextLink(header: string | null): string | null {
  if (header === null) return null;
  for (const part of header.split(",")) {
    let start = part.indexOf("<");
    while (start !== -1) {
      const end = part.indexOf(">", start + 1);
      if (end === -1) break;
      if (end > start + 1) {
        let cursor = end + 1;
        while (cursor < part.length && /\s/.test(part[cursor] ?? "")) cursor += 1;
        if (part[cursor] === ";") {
          cursor += 1;
          while (cursor < part.length && /\s/.test(part[cursor] ?? "")) cursor += 1;
          if (/^rel="?next"?/i.test(part.slice(cursor, cursor + 10))) return part.slice(start + 1, end);
        }
      }
      start = part.indexOf("<", end + 1);
    }
  }
  return null;
}

/**
 * A read-only GitHub REST client. It can only issue GET requests, so a bug elsewhere cannot write to GitHub, and it sends
 * the token only to the configured API origin (never to the storage host a log download is redirected to).
 */
export class GitHubClient {
  readonly apiUrl: string;
  readonly #origin: string;
  readonly #options: GitHubClientOptions;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #now: () => number;

  constructor(options: GitHubClientOptions) {
    const token = options.token;
    if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) {
      throw new GitHubApiError("GITHUB_NOT_CONFIGURED", "the GitHub token is empty or contains spaces or control characters", { retryable: false });
    }
    let url: URL;
    try {
      url = new URL(options.apiUrl ?? DEFAULT_API_URL);
    } catch {
      throw new GitHubApiError("GITHUB_NOT_CONFIGURED", "GITHUB_API_URL is not a valid URL", { retryable: false });
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
      throw new GitHubApiError("GITHUB_NOT_CONFIGURED", "GITHUB_API_URL must be https (http is allowed only for localhost)", { retryable: false });
    }
    if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
      throw new GitHubApiError("GITHUB_NOT_CONFIGURED", "GITHUB_API_URL must not contain credentials, a query or a fragment", { retryable: false });
    }
    this.#options = options;
    this.#token = token;
    this.#origin = url.origin;
    const serializedUrl = url.toString();
    let end = serializedUrl.length;
    while (serializedUrl[end - 1] === "/") end -= 1;
    this.apiUrl = serializedUrl.slice(0, end);
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#now = options.now ?? Date.now;
  }

  /** A client with the same configuration and its own audit observer and/or abort signal (combined with any signal it already has). */
  scoped(overrides: { observer?: (event: GitHubRequestEvent) => void; signal?: AbortSignal }): GitHubClient {
    const { signal: parent } = this.#options;
    const signal = parent !== undefined && overrides.signal !== undefined ? AbortSignal.any([parent, overrides.signal]) : (overrides.signal ?? parent);
    return new GitHubClient({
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

  #url(path: string, query: Record<string, string | number> = {}): URL {
    if (!path.startsWith("/")) throw new TypeError("a GitHub API path must start with /");
    const url = new URL(`${this.apiUrl}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    return url;
  }

  #headers(url: URL, accept: string): Record<string, string> {
    const headers: Record<string, string> = { accept, "user-agent": "redline-ci-watcher", "x-github-api-version": API_VERSION };
    if (url.origin === this.#origin) headers.authorization = `Bearer ${this.#token}`;
    return headers;
  }

  #label(url: URL): string {
    return url.origin === this.#origin ? url.pathname : url.origin;
  }

  #observe(url: URL, status: number | null, attempt: number, response: Response | null, outcome: GitHubRequestEvent["outcome"]): void {
    this.#options.observer?.({
      method: "GET",
      target: this.#label(url),
      status,
      attempt,
      rateLimitRemaining: number(response?.headers.get("x-ratelimit-remaining") ?? null),
      outcome
    });
  }

  #backoff(retries: number): number {
    const exponential = Math.min(this.#setting("retryMaxDelayMs"), this.#setting("retryBaseDelayMs") * 2 ** retries);
    return Math.round(exponential * (0.5 + Math.random() / 2));
  }

  #callerAborted(): GitHubApiError | undefined {
    return this.#options.signal?.aborted
      ? new GitHubApiError("GITHUB_TIMEOUT", "the GitHub request was cancelled because its deadline passed", { retryable: false })
      : undefined;
  }

  #transportError(error: unknown, target: string): GitHubApiError {
    const aborted = this.#callerAborted();
    if (aborted) return aborted;
    const name = (error as { name?: unknown } | null)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      return new GitHubApiError("GITHUB_TIMEOUT", `GitHub did not answer ${target} in time`, { retryable: true });
    }
    const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
    return new GitHubApiError("GITHUB_NETWORK_ERROR", `cannot reach GitHub for ${target}${typeof cause === "string" ? ` (${cause})` : ""}`, { retryable: true });
  }

  async #statusError(response: Response, url: URL): Promise<{ error: GitHubApiError; waitMs: number | null }> {
    const status = response.status;
    const target = this.#label(url);
    let detail = "";
    try {
      const text = (await response.text()).slice(0, MAX_ERROR_BODY_CHARS);
      const message = (JSON.parse(text) as { message?: unknown } | null)?.message;
      detail = typeof message === "string" ? message : "";
    } catch {
      // A body that is not JSON carries nothing worth reporting.
    }
    const safe = this.redact(detail).replace(/\s+/g, " ").slice(0, MAX_MESSAGE_CHARS);
    const remaining = number(response.headers.get("x-ratelimit-remaining"));
    const resetSeconds = number(response.headers.get("x-ratelimit-reset"));
    const resetAt = resetSeconds === null ? null : new Date(resetSeconds * 1000);
    const retryAfter = retryAfterMs(response.headers.get("retry-after"), this.#now());
    const fail = (code: GitHubErrorCode, message: string, retryable: boolean, waitMs: number | null = null) => ({
      error: new GitHubApiError(code, message, { status, retryable, resetAt }),
      waitMs
    });

    if (status === 429 || (status === 403 && (remaining === 0 || retryAfter !== null || /rate limit/i.test(detail)))) {
      const waitMs = retryAfter ?? (resetAt === null ? null : Math.max(0, resetAt.getTime() - this.#now()) + 1_000);
      const when = resetAt === null ? "" : ` and resets at ${resetAt.toISOString()}`;
      return fail("GITHUB_RATE_LIMITED", `GitHub rate limit reached${when}`, true, waitMs);
    }
    if (status === 401) return fail("GITHUB_UNAUTHORIZED", "GitHub rejected the token (HTTP 401): check that GITHUB_TOKEN is valid and has not expired", false);
    if (status === 403) {
      return fail("GITHUB_FORBIDDEN", `GitHub refused ${target} (HTTP 403${safe ? `: ${safe}` : ""}): the token probably lacks a read permission (Actions, Pull requests or Contents)`, false);
    }
    if (status === 404) return fail("GITHUB_NOT_FOUND", `GitHub returned 404 for ${target}: it does not exist, has expired, or the token cannot see it`, false);
    if (status === 410) return fail("GITHUB_GONE", `GitHub reports ${target} is gone (HTTP 410)`, false);
    if (status === 500 || status === 502 || status === 503 || status === 504) return fail("GITHUB_SERVER_ERROR", `GitHub failed with HTTP ${status} for ${target}`, true);
    return fail("GITHUB_REQUEST_REJECTED", `GitHub answered HTTP ${status} for ${target}${safe ? `: ${safe}` : ""}`, false);
  }

  /** One logical GET: retries transient failures within the configured bounds and follows a bounded number of redirects. */
  async #get(start: URL, accept: string, timeoutMs: number): Promise<Response> {
    let url = start;
    let retries = 0;
    let redirects = 0;
    for (let attempt = 1; ; attempt += 1) {
      const cancelled = this.#callerAborted();
      if (cancelled) throw cancelled;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = this.#options.signal === undefined ? timeout : AbortSignal.any([timeout, this.#options.signal]);
      let response: Response;
      try {
        response = await this.#fetch(url, { method: "GET", redirect: "manual", headers: this.#headers(url, accept), signal });
      } catch (error) {
        const failure = this.#transportError(error, this.#label(url));
        const retry = failure.retryable && retries < this.#setting("maxRetries");
        this.#observe(url, null, attempt, null, retry ? "retry" : "error");
        if (!retry) throw failure;
        await this.#wait(this.#backoff(retries));
        retries += 1;
        continue;
      }

      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await response.body?.cancel().catch(() => undefined);
        this.#observe(url, response.status, attempt, response, "ok");
        redirects += 1;
        const next = this.#redirectTarget(url, location);
        if (redirects > MAX_REDIRECTS || next === undefined) {
          throw new GitHubApiError("GITHUB_BAD_RESPONSE", "GitHub redirected a request somewhere it is not safe to follow", { status: response.status, retryable: false });
        }
        url = next;
        continue;
      }
      if (response.ok) {
        this.#observe(url, response.status, attempt, response, "ok");
        return response;
      }

      const { error, waitMs } = await this.#statusError(response, url);
      const withinWait = error.code !== "GITHUB_RATE_LIMITED" || (waitMs !== null && waitMs <= this.#setting("maxRateLimitWaitMs"));
      const retry = error.retryable && retries < this.#setting("maxRetries") && withinWait;
      this.#observe(url, response.status, attempt, response, retry ? "retry" : "error");
      if (!retry) throw error;
      await this.#wait(waitMs ?? this.#backoff(retries));
      retries += 1;
    }
  }

  async #wait(ms: number): Promise<void> {
    try {
      await this.#sleep(ms, this.#options.signal);
    } catch {
      throw this.#callerAborted() ?? new GitHubApiError("GITHUB_TIMEOUT", "the wait between GitHub retries was interrupted", { retryable: false });
    }
  }

  /** A redirect is followed only to https, or to the API's own origin; it never carries the token to another origin. */
  #redirectTarget(from: URL, location: string): URL | undefined {
    let target: URL;
    try {
      target = new URL(location, from);
    } catch {
      return undefined;
    }
    return target.protocol === "https:" || target.origin === this.#origin ? target : undefined;
  }

  async #json(response: Response, target: string): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw this.#callerAborted() ?? new GitHubApiError("GITHUB_BAD_RESPONSE", `GitHub sent a body for ${target} that is not valid JSON`, { retryable: true });
    }
  }

  async getJson(path: string, query: Record<string, string | number> = {}): Promise<unknown> {
    return this.#json(await this.#get(this.#url(path, query), JSON_ACCEPT, this.#setting("requestTimeoutMs")), path);
  }

  /**
   * Follows `Link: rel="next"` for up to `maxPages` pages of 100. `pick` extracts the page's items from its body.
   * `truncated` says more pages existed than were read.
   */
  async paginate(
    path: string,
    query: Record<string, string | number>,
    pick: (body: unknown) => unknown[],
    maxPages: number
  ): Promise<{ items: unknown[]; truncated: boolean }> {
    const items: unknown[] = [];
    let url: URL | undefined = this.#url(path, { ...query, per_page: 100 });
    for (let page = 1; url !== undefined; page += 1) {
      const response = await this.#get(url, JSON_ACCEPT, this.#setting("requestTimeoutMs"));
      items.push(...pick(await this.#json(response, path)));
      const next = parseNextLink(response.headers.get("link"));
      if (next === null) return { items, truncated: false };
      if (page >= maxPages) return { items, truncated: true };
      const nextUrl: URL | undefined = this.#redirectTarget(url, next);
      if (nextUrl === undefined || nextUrl.origin !== this.#origin) {
        throw new GitHubApiError("GITHUB_BAD_RESPONSE", "GitHub sent a pagination link to a different origin", { retryable: false });
      }
      url = nextUrl;
    }
    return { items, truncated: false };
  }

  /**
   * Downloads a plain-text log and keeps only its last `keepLines` lines, so a huge log never sits in memory. A log over
   * `maxBytes` is refused rather than silently cut at its start, because the failure is usually at the end.
   */
  async getLogTail(path: string, limits: { maxBytes: number; keepLines: number; timeoutMs?: number }): Promise<{ lines: string[]; omittedLines: number }> {
    const response = await this.#get(this.#url(path), JSON_ACCEPT, limits.timeoutMs ?? 60_000);
    const decoder = new TextDecoder("utf-8");
    const lines: string[] = [];
    let omitted = 0;
    let carry = "";
    let bytes = 0;
    const push = (line: string): void => {
      lines.push(line.endsWith("\r") ? line.slice(0, -1) : line);
      if (lines.length > limits.keepLines * 2) {
        const drop = lines.length - limits.keepLines;
        lines.splice(0, drop);
        omitted += drop;
      }
    };
    try {
      if (response.body !== null) {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          bytes += chunk.byteLength;
          if (bytes > limits.maxBytes) {
            throw new GitHubApiError("GITHUB_LOG_TOO_LARGE", `the job log is larger than ${limits.maxBytes} bytes`, { retryable: false });
          }
          const parts = (carry + decoder.decode(chunk, { stream: true })).split("\n");
          carry = parts.pop() ?? "";
          parts.forEach(push);
        }
      }
      carry += decoder.decode();
      if (carry !== "") push(carry);
    } catch (error) {
      if (error instanceof GitHubApiError) throw error;
      throw this.#transportError(error, path);
    }
    if (lines.length > limits.keepLines) {
      omitted += lines.length - limits.keepLines;
      lines.splice(0, lines.length - limits.keepLines);
    }
    if (lines[0]?.startsWith("\uFEFF")) lines[0] = lines[0].slice(1);
    return { lines, omittedLines: omitted };
  }
}
