import { request as httpsRequest } from "node:https";
import { readFileSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { IDENTITY_HEADERS } from "./policy.ts";

/**
 * What the gateway needs from the real provider. The worker never talks to GitHub: the gateway does, with a credential the
 * worker never sees. `Upstream` is an interface so tests can substitute a scripted provider; `CopilotUpstream` is the real
 * implementation and is only ever pointed at GitHub by an explicit, approved live run.
 */
export type ClientIdentity = Record<string, string>;
export type UpstreamResponse = { status: number; headers: Record<string, string>; body: Readable };

export interface Upstream {
  models(identity: ClientIdentity, signal: AbortSignal): Promise<UpstreamResponse>;
  inference(path: "/chat/completions" | "/responses", identity: ClientIdentity, body: Buffer, signal: AbortSignal): Promise<UpstreamResponse>;
}

export type TransportRequest = { method: "GET" | "POST"; url: URL; headers: Record<string, string>; body?: Buffer; signal: AbortSignal };
export type Transport = (request: TransportRequest) => Promise<UpstreamResponse>;

const KEPT_RESPONSE_HEADERS = ["content-type", "cache-control", "x-request-id", "x-github-request-id"];

/** Direct HTTPS with certificate validation, no redirects, no proxy. A 3xx is returned as-is and treated as a failure by the caller. */
export const httpsTransport: Transport = (input) =>
  new Promise((resolve, reject) => {
    const req = httpsRequest(
      input.url,
      { method: input.method, headers: { ...input.headers, ...(input.body ? { "content-length": String(input.body.length) } : {}) }, signal: input.signal, minVersion: "TLSv1.2" },
      (res) => {
        const headers: Record<string, string> = {};
        for (const name of KEPT_RESPONSE_HEADERS) {
          const value = res.headers[name];
          if (typeof value === "string") headers[name] = value;
        }
        resolve({ status: res.statusCode ?? 502, headers, body: res });
      }
    );
    req.on("error", reject);
    if (input.body) req.write(input.body);
    req.end();
  });

export class UpstreamError extends Error {
  readonly status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = "UpstreamError";
    this.status = status;
  }
}

const readAll = async (body: Readable, limit: number): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.length;
    if (total > limit) throw new UpstreamError("the provider's response is too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
};

export type CopilotUpstreamConfig = {
  /** Supplies the long-lived GitHub token. It is called per token refresh and its result is never stored on disk or logged. */
  githubToken: () => string;
  /** Host that serves `/copilot_internal/v2/token`. */
  githubApiHost?: string;
  transport?: Transport;
  now?: () => number;
  /** Hosts a returned `endpoints.api` may name (suffix match), so a response can never redirect traffic to an arbitrary host. */
  apiHostSuffixes?: readonly string[];
};

type CachedToken = { token: string; expiresAtMs: number; apiBase: URL };

export class CopilotUpstream implements Upstream {
  readonly #config: Required<Omit<CopilotUpstreamConfig, "transport" | "now">> & { transport: Transport; now: () => number };
  #cached: CachedToken | null = null;
  #refreshing: Promise<CachedToken> | null = null;

  constructor(config: CopilotUpstreamConfig) {
    this.#config = {
      githubToken: config.githubToken,
      githubApiHost: config.githubApiHost ?? "api.github.com",
      apiHostSuffixes: config.apiHostSuffixes ?? [".githubcopilot.com"],
      transport: config.transport ?? httpsTransport,
      now: config.now ?? Date.now
    };
  }

  #outbound(identity: ClientIdentity, extra: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const name of IDENTITY_HEADERS) if (identity[name] !== undefined) headers[name] = identity[name] as string;
    return { ...headers, ...extra };
  }

  async #token(identity: ClientIdentity, signal: AbortSignal): Promise<CachedToken> {
    const cached = this.#cached;
    if (cached !== null && cached.expiresAtMs - this.#config.now() > 60_000) return cached;
    if (this.#refreshing !== null) return this.#refreshing;
    this.#refreshing = (async () => {
      const response = await this.#config.transport({
        method: "GET",
        url: new URL(`https://${this.#config.githubApiHost}/copilot_internal/v2/token`),
        headers: this.#outbound(identity, { authorization: `token ${this.#config.githubToken()}`, accept: "application/json" }),
        signal
      });
      const text = (await readAll(response.body, 256 * 1024)).toString("utf8");
      if (response.status !== 200) throw new UpstreamError(`the provider refused the token exchange (${response.status})`, response.status === 401 || response.status === 403 ? 502 : 502);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new UpstreamError("the token exchange did not return JSON");
      }
      const object = parsed as { token?: unknown; expires_at?: unknown; endpoints?: { api?: unknown } };
      if (typeof object.token !== "string" || object.token.length < 8 || typeof object.expires_at !== "number" || typeof object.endpoints?.api !== "string") {
        throw new UpstreamError("the token exchange response has an unexpected shape");
      }
      const apiBase = new URL(object.endpoints.api);
      if (apiBase.protocol !== "https:" || apiBase.username !== "" || apiBase.password !== "" || !this.#config.apiHostSuffixes.some((suffix) => apiBase.hostname.endsWith(suffix))) {
        throw new UpstreamError("the token exchange named an API host that is not permitted");
      }
      const fresh: CachedToken = { token: object.token, expiresAtMs: object.expires_at * 1000, apiBase };
      this.#cached = fresh;
      return fresh;
    })().finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  async #call(method: "GET" | "POST", path: string, identity: ClientIdentity, body: Buffer | undefined, signal: AbortSignal): Promise<UpstreamResponse> {
    const token = await this.#token(identity, signal);
    const url = new URL(path, token.apiBase);
    if (url.origin !== token.apiBase.origin) throw new UpstreamError("refusing a request that leaves the provider's API origin");
    return this.#config.transport({
      method,
      url,
      headers: this.#outbound(identity, { authorization: `Bearer ${token.token}`, accept: method === "GET" ? "application/json" : "*/*", ...(body ? { "content-type": "application/json" } : {}) }),
      ...(body ? { body } : {}),
      signal
    });
  }

  models(identity: ClientIdentity, signal: AbortSignal): Promise<UpstreamResponse> {
    return this.#call("GET", "/models", identity, undefined, signal);
  }

  inference(path: "/chat/completions" | "/responses", identity: ClientIdentity, body: Buffer, signal: AbortSignal): Promise<UpstreamResponse> {
    return this.#call("POST", path, identity, body, signal);
  }
}

/**
 * Reads the long-lived GitHub token from a Tirion account file. The caller (the trusted supervisor) owns this file; the worker's
 * container has no access to it. Only the `github_token` field is read and nothing else is retained.
 */
export function readCopilotGithubToken(accountFile: string): string {
  const stat = statSync(accountFile);
  if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("the Copilot account file is not a regular file of at most 64 KiB");
  const parsed = JSON.parse(readFileSync(accountFile, "utf8")) as { github_token?: unknown };
  const token = parsed.github_token;
  if (typeof token !== "string" || !/^[A-Za-z0-9_]{20,255}$/.test(token)) throw new Error("the Copilot account file holds no usable GitHub token");
  return token;
}
