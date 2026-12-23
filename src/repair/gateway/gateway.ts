import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttp, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createHttps, type Server as HttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import { once } from "node:events";
import type { TLSSocket } from "node:tls";
import { GatewayJournal } from "./journal.ts";
import { acceptServedModel, classifyRoute, constantTimeEqual, decideConnect, hostsFor, inspectInferenceBody, pickIdentity, PINNED_MODEL, PINNED_PROVIDER, type GatewayHosts, type RouteName } from "./policy.ts";
import type { ClientIdentity, Upstream, UpstreamResponse } from "./upstream.ts";
import { GatewayCa } from "./x509.ts";

/**
 * The supervisor-side gateway. The worker is told that a GitHub Enterprise domain (`domain`) is its GitHub and Copilot host and
 * that `HTTPS_PROXY` is a loopback address; this server is the only thing behind that address. It
 *
 *   - terminates TLS for exactly three names with a short-lived, name-constrained CA the worker trusts,
 *   - serves the device sign-in and token exchange with PLACEHOLDER credentials minted here (the real GitHub token never leaves
 *     the supervisor, and the placeholders mean nothing to GitHub),
 *   - forwards only `/models` (filtered to the pinned model) and `/chat/completions` (or `/responses`) for the pinned model to
 *     the real provider through `Upstream`, using the real credential,
 *   - refuses every other CONNECT target, host, path and model, and records it, and
 *   - journals every exchange before it is forwarded, including the model the provider reports having served.
 *
 * It does not make the worker's repair acceptable by itself, and its journal is not tamper-proof against another process of
 * the same Windows user.
 */
export type GatewayLimits = {
  maxInferenceRequests: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  maxSockets: number;
  socketIdleMs: number;
  deadlineMs: number;
  maxDeniedRecords: number;
  /** How long a placeholder session token stays valid. It must outlive the worker run: the worker cannot rewrite its credential file. */
  sessionLifetimeMs: number;
};

const DEFAULT_LIMITS: GatewayLimits = {
  maxInferenceRequests: 200,
  maxRequestBytes: 8 * 1024 * 1024,
  maxResponseBytes: 64 * 1024 * 1024,
  maxSockets: 16,
  socketIdleMs: 120_000,
  deadlineMs: 6 * 3_600_000,
  maxDeniedRecords: 200,
  sessionLifetimeMs: 30 * 60_000
};

export type GatewayConfig = {
  repairId: string;
  domain: string;
  ca: GatewayCa;
  upstream: Upstream;
  journalPath: string;
  limits?: Partial<GatewayLimits>;
  allowResponsesEndpoint?: boolean;
  /** Extra provider-reported model names accepted as the pinned model. Empty by default: only an exact match is accepted. */
  servedModelAliases?: readonly string[];
  now?: () => Date;
};

export type GatewaySummary = {
  inferenceStarted: number;
  inferenceCompleted: number;
  inferenceFailed: number;
  modelsExchanges: number;
  denied: number;
  violations: number;
  connectsAllowed: number;
  connectsDenied: number;
};

const sha16 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex").slice(0, 16);
const short = (text: string, max = 200): string => text.replace(/[\r\n]+/g, " ").slice(0, max);

class BodyTooLarge extends Error {}
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        reject(new BodyTooLarge());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("client aborted")));
  });
}

/** Watches a provider response for the model it says it served, token usage and whether it finished. Treats everything as untrusted text. */
class ResponseObserver {
  readonly models = new Set<string>();
  usage: unknown = null;
  finishReason: string | null = null;
  done = false;
  malformedLines = 0;
  bytes = 0;
  #buffer = "";
  readonly #decoder = new TextDecoder("utf-8");

  #inspect(value: unknown): void {
    if (typeof value !== "object" || value === null) return;
    const object = value as Record<string, unknown>;
    const response = typeof object.response === "object" && object.response !== null ? (object.response as Record<string, unknown>) : null;
    for (const candidate of [object.model, response?.model]) if (typeof candidate === "string") this.models.add(candidate);
    for (const candidate of [object.usage, response?.usage]) if (candidate !== undefined && candidate !== null) this.usage = candidate;
    const choices = object.choices;
    if (Array.isArray(choices)) {
      for (const choice of choices) {
        const reason = (choice as { finish_reason?: unknown } | null)?.finish_reason;
        if (typeof reason === "string") this.finishReason = reason;
      }
    }
    if (object.type === "response.completed" || object.type === "response.failed" || object.type === "response.incomplete") {
      this.done = true;
      this.finishReason = String(object.type);
    }
  }

  /** Returns false when a single event line grows past a sane bound. */
  feedSse(chunk: Buffer): boolean {
    this.bytes += chunk.length;
    this.#buffer += this.#decoder.decode(chunk, { stream: true });
    let newline = this.#buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.#buffer.slice(0, newline).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") this.done = true;
        else {
          try {
            this.#inspect(JSON.parse(payload));
          } catch {
            this.malformedLines += 1;
          }
        }
      }
      newline = this.#buffer.indexOf("\n");
    }
    return this.#buffer.length < 4 * 1024 * 1024;
  }

  feedJson(body: Buffer): void {
    this.bytes += body.length;
    try {
      this.#inspect(JSON.parse(body.toString("utf8")));
      this.done = true;
    } catch {
      this.malformedLines += 1;
    }
  }
}

export class CopilotGateway {
  readonly hosts: GatewayHosts;
  readonly journal: GatewayJournal;
  readonly caCertificatePem: string;
  readonly #config: GatewayConfig;
  readonly #limits: GatewayLimits;
  readonly #http: HttpServer;
  readonly #https: HttpsServer;
  readonly #sockets = new Set<Duplex>();
  readonly #oauthPlaceholder = `gho_${randomBytes(18).toString("hex")}`;
  readonly #deviceSecret = `rl-${randomBytes(16).toString("hex")}`;
  #deviceIssued = false;
  #signedIn = false;
  #session: { token: string; expiresAtMs: number } | null = null;
  #identity: ClientIdentity = {};
  #seq = 0;
  #closed = false;
  #deniedRecorded = 0;
  readonly #summary: GatewaySummary = { inferenceStarted: 0, inferenceCompleted: 0, inferenceFailed: 0, modelsExchanges: 0, denied: 0, violations: 0, connectsAllowed: 0, connectsDenied: 0 };
  readonly #startedAt: number;
  readonly #now: () => Date;
  #deadlineTimer: NodeJS.Timeout | null = null;
  #port = 0;

  private constructor(config: GatewayConfig, journal: GatewayJournal, leaf: { certificatePem: string; privateKeyPem: string }) {
    this.#config = config;
    this.#limits = { ...DEFAULT_LIMITS, ...config.limits };
    this.hosts = hostsFor(config.domain);
    this.journal = journal;
    this.caCertificatePem = config.ca.certificatePem;
    this.#now = config.now ?? (() => new Date());
    this.#startedAt = this.#now().getTime();
    this.#http = createHttp((req, res) => {
      this.#deny("route_denied", { where: "plain_http", method: req.method, reason: "this port is a CONNECT-only proxy" });
      res.writeHead(405, { allow: "CONNECT", connection: "close" });
      res.end();
    });
    this.#http.on("connect", (req, socket, head) => this.#onConnect(req, socket, head));
    this.#http.on("clientError", (_error, socket) => socket.destroy());
    this.#https = createHttps({ key: leaf.privateKeyPem, cert: leaf.certificatePem, minVersion: "TLSv1.2", ALPNProtocols: ["http/1.1"] }, (req, res) => {
      void this.#route(req, res).catch((error) => {
        this.#journalSafe("violation", { kind: "handler_error", message: short(String((error as Error).message)) });
        if (!res.headersSent) this.#json(res, 500, { error: "gateway_error" });
        else res.destroy();
      });
    });
    this.#https.requestTimeout = 180_000;
    this.#https.headersTimeout = 30_000;
    this.#https.maxHeadersCount = 64;
  }

  static async start(config: GatewayConfig): Promise<CopilotGateway> {
    const hosts = hostsFor(config.domain);
    const leaf = config.ca.issueServerCertificate([hosts.login, hosts.api, hosts.copilotApi]);
    const journal = GatewayJournal.create(
      config.journalPath,
      { repairId: config.repairId, domain: config.domain, pinned: { provider: PINNED_PROVIDER, model: PINNED_MODEL }, caSha256: sha16(config.ca.certificatePem), responsesEnabled: config.allowResponsesEndpoint === true },
      config.now ? { now: config.now } : {}
    );
    const gateway = new CopilotGateway(config, journal, leaf);
    await new Promise<void>((resolve, reject) => {
      gateway.#http.once("error", reject);
      gateway.#http.listen(0, "127.0.0.1", () => resolve());
    });
    gateway.#port = (gateway.#http.address() as { port: number }).port;
    gateway.#deadlineTimer = setTimeout(() => void gateway.#expire(), gateway.#limits.deadlineMs);
    gateway.#deadlineTimer.unref();
    return gateway;
  }

  get port(): number {
    return this.#port;
  }

  /** The proxy URL a worker is given. Always loopback; reachable only through the supervisor's pipe bridge from a container. */
  get proxyUrl(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  get summary(): Readonly<GatewaySummary> {
    return this.#summary;
  }

  get expired(): boolean {
    return this.#now().getTime() - this.#startedAt > this.#limits.deadlineMs;
  }

  #journalSafe(kind: Parameters<GatewayJournal["append"]>[0], data: Record<string, unknown>): void {
    try {
      this.journal.append(kind, data);
    } catch {
      // A full or unwritable journal must not crash a request handler; evidence assessment treats a missing `closed` record,
      // or a started exchange without a completion, as incomplete.
    }
  }

  #deny(kind: "connect_denied" | "route_denied", data: Record<string, unknown>): void {
    this.#summary.denied += 1;
    if (kind === "connect_denied") this.#summary.connectsDenied += 1;
    if (this.#deniedRecorded >= this.#limits.maxDeniedRecords) return;
    this.#deniedRecorded += 1;
    this.#journalSafe(kind, data);
  }

  #violation(data: Record<string, unknown>): void {
    this.#summary.violations += 1;
    this.#journalSafe("violation", data);
  }

  #onConnect(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => undefined);
    if (this.#closed || this.expired) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n");
      return;
    }
    const decision = decideConnect(String(req.url), this.hosts);
    if (!decision.allowed) {
      this.#deny("connect_denied", { target: short(String(req.url), 120), reason: decision.reason });
      socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
      return;
    }
    if (this.#sockets.size >= this.#limits.maxSockets) {
      this.#deny("connect_denied", { target: decision.host, reason: "too many concurrent connections" });
      socket.end("HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n");
      return;
    }
    this.#summary.connectsAllowed += 1;
    if (this.#summary.connectsAllowed <= 300) this.#journalSafe("connect_allowed", { host: decision.host });
    this.#sockets.add(socket);
    socket.on("close", () => this.#sockets.delete(socket));
    (socket as unknown as { setTimeout(ms: number, cb: () => void): void }).setTimeout(this.#limits.socketIdleMs, () => socket.destroy());
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) socket.unshift(head);
    this.#https.emit("connection", socket);
  }

  #json(res: ServerResponse, status: number, value: unknown): void {
    const body = JSON.stringify(value);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  }

  #authorized(req: IncomingMessage, scheme: "token" | "Bearer"): boolean {
    const supplied = req.headers.authorization;
    if (typeof supplied !== "string") return false;
    if (scheme === "token") {
      // GitHub accepts either scheme for an OAuth token and the installed Tirion sends "Bearer"; both name the same placeholder.
      return constantTimeEqual(supplied, `token ${this.#oauthPlaceholder}`) || constantTimeEqual(supplied, `Bearer ${this.#oauthPlaceholder}`);
    }
    const session = this.#session;
    return session !== null && this.#now().getTime() < session.expiresAtMs && constantTimeEqual(supplied, `Bearer ${session.token}`);
  }

  async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = req.headers.host;
    const sni = (req.socket as TLSSocket).servername;
    const decision = classifyRoute({ host, method: req.method, url: req.url }, this.hosts, { allowResponses: this.#config.allowResponsesEndpoint === true });
    if (this.#closed || this.expired) return this.#json(res, 503, { error: "gateway_closed" });
    if (host === undefined || sni !== host) {
      this.#deny("route_denied", { reason: "host header does not match the TLS server name", host: short(String(host), 80) });
      req.resume();
      return this.#json(res, 421, { error: "misdirected_request" });
    }
    if ("denied" in decision) {
      this.#deny("route_denied", { method: req.method, host, path: short(String(req.url), 120), reason: decision.denied });
      req.resume();
      return this.#json(res, 404, { error: "not_found" });
    }
    switch (decision.route) {
      case "device_code":
        return this.#deviceCode(req, res);
      case "access_token":
        return this.#accessToken(req, res);
      case "copilot_token":
        return this.#copilotToken(req, res);
      case "models":
        return this.#models(req, res);
      case "chat_completions":
      case "responses":
        return this.#inference(req, res, decision.route);
    }
  }

  async #deviceCode(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await readBody(req, 4096).catch(() => Buffer.alloc(0));
    if (this.#deviceIssued) {
      this.#deny("route_denied", { route: "device_code", reason: "a device code was already issued for this repair" });
      return this.#json(res, 403, { error: "access_denied" });
    }
    this.#deviceIssued = true;
    this.#journalSafe("device_flow", { step: "code_issued" });
    this.#json(res, 200, { device_code: this.#deviceSecret, user_code: "REDL-INE0", verification_uri: `https://${this.hosts.login}/login/device`, expires_in: 900, interval: 1 });
  }

  async #accessToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readBody(req, 4096).catch(() => Buffer.alloc(0))).toString("utf8");
    const supplied = new URLSearchParams(body).get("device_code") ?? "";
    if (!this.#deviceIssued || this.#signedIn || !constantTimeEqual(supplied, this.#deviceSecret)) {
      this.#deny("route_denied", { route: "access_token", reason: "unknown, repeated or out-of-order device code" });
      return this.#json(res, 200, { error: "expired_token" });
    }
    this.#signedIn = true;
    this.#journalSafe("device_flow", { step: "signed_in" });
    this.#journalSafe("token_issued", { kind: "oauth_placeholder", digest: sha16(this.#oauthPlaceholder) });
    this.#json(res, 200, { access_token: this.#oauthPlaceholder, token_type: "bearer", scope: "read:user" });
  }

  async #copilotToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.resume();
    if (!this.#signedIn || !this.#authorized(req, "token")) {
      this.#deny("route_denied", { route: "copilot_token", reason: "missing or wrong placeholder credential" });
      return this.#json(res, 401, { message: "Bad credentials" });
    }
    this.#identity = { ...this.#identity, ...pickIdentity(req.headers) };
    const now = this.#now().getTime();
    const remaining = this.#startedAt + this.#limits.deadlineMs - now;
    const lifetime = Math.min(this.#limits.sessionLifetimeMs, remaining);
    if (lifetime < 30_000) return this.#json(res, 503, { error: "gateway_closing" });
    const token = `rlgw_${randomBytes(24).toString("hex")}`;
    this.#session = { token, expiresAtMs: now + lifetime };
    this.#journalSafe("token_issued", { kind: "session", digest: sha16(token), lifetimeMs: lifetime });
    this.#json(res, 200, { token, expires_at: Math.floor((now + lifetime) / 1000), refresh_in: Math.max(60, Math.floor(lifetime / 1000) - 60), endpoints: { api: `https://${this.hosts.copilotApi}` }, chat_enabled: true, sku: "redline_gateway" });
  }

  async #models(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.resume();
    if (!this.#authorized(req, "Bearer")) return this.#unauthorized(res, "models");
    this.#summary.modelsExchanges += 1;
    const seq = ++this.#seq;
    this.#journalSafe("exchange_started", { seq, route: "models" });
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    const started = this.#now().getTime();
    try {
      const upstream = await this.#config.upstream.models(this.#identity, controller.signal);
      const text = await this.#readUpstream(upstream, 4 * 1024 * 1024);
      if (upstream.status !== 200) {
        this.#journalSafe("exchange_completed", { seq, route: "models", status: upstream.status, outcome: "provider_status", durationMs: this.#now().getTime() - started });
        return this.#json(res, upstream.status === 429 ? 429 : 502, { error: "provider_error" });
      }
      const parsed = JSON.parse(text) as { data?: unknown } & Record<string, unknown>;
      const data = Array.isArray(parsed.data) ? (parsed.data as { id?: unknown }[]).filter((entry) => entry?.id === PINNED_MODEL) : [];
      this.#journalSafe("exchange_completed", { seq, route: "models", status: 200, outcome: "complete", pinnedModelListed: data.length > 0, durationMs: this.#now().getTime() - started });
      this.#json(res, 200, { ...parsed, data });
    } catch (error) {
      this.#journalSafe("exchange_completed", { seq, route: "models", outcome: "failed", error: short(String((error as Error).message)), durationMs: this.#now().getTime() - started });
      if (!res.headersSent) this.#json(res, 502, { error: "provider_unreachable" });
    }
  }

  #unauthorized(res: ServerResponse, route: string): void {
    this.#deny("route_denied", { route, reason: "missing, wrong or expired session credential" });
    this.#json(res, 401, { message: "Bad credentials" });
  }

  async #readUpstream(upstream: UpstreamResponse, limit: number): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of upstream.body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += buffer.length;
      if (total > limit) throw new Error("the provider's response is too large");
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async #inference(req: IncomingMessage, res: ServerResponse, route: RouteName): Promise<void> {
    if (!this.#authorized(req, "Bearer")) {
      req.resume();
      return this.#unauthorized(res, route);
    }
    if (this.#summary.inferenceStarted >= this.#limits.maxInferenceRequests) {
      req.resume();
      this.#deny("route_denied", { route, reason: "inference request budget exhausted" });
      return this.#json(res, 429, { error: "request_budget_exhausted" });
    }
    let body: Buffer;
    try {
      body = await readBody(req, this.#limits.maxRequestBytes);
    } catch (error) {
      this.#deny("route_denied", { route, reason: error instanceof BodyTooLarge ? "request body too large" : "request body unreadable" });
      return this.#json(res, error instanceof BodyTooLarge ? 413 : 400, { error: "bad_request" });
    }
    const inspected = inspectInferenceBody(body);
    if (!inspected.ok) {
      this.#deny("route_denied", { route, code: inspected.code, reason: inspected.reason });
      return this.#json(res, inspected.status, { error: inspected.code, message: inspected.reason });
    }

    const seq = ++this.#seq;
    this.#summary.inferenceStarted += 1;
    // Durable before anything leaves the supervisor: a crash after this point still shows an exchange may have happened.
    this.journal.append("exchange_started", { seq, route, requestedModel: inspected.model, requestBytes: body.length, requestSha256: sha16(body), stream: inspected.stream });
    const controller = new AbortController();
    let clientGone = false;
    res.on("close", () => {
      if (!res.writableFinished) {
        clientGone = true;
        controller.abort();
      }
    });
    const started = this.#now().getTime();
    const observer = new ResponseObserver();
    const finish = (outcome: string, extra: Record<string, unknown> = {}): void => {
      if (outcome === "complete") this.#summary.inferenceCompleted += 1;
      else this.#summary.inferenceFailed += 1;
      this.#journalSafe("exchange_completed", {
        seq,
        route,
        outcome,
        servedModels: [...observer.models],
        usage: observer.usage,
        finishReason: observer.finishReason,
        responseBytes: observer.bytes,
        malformedLines: observer.malformedLines,
        durationMs: this.#now().getTime() - started,
        ...extra
      });
    };

    let upstream: UpstreamResponse;
    try {
      upstream = await this.#config.upstream.inference(route === "responses" ? "/responses" : "/chat/completions", this.#identity, body, controller.signal);
    } catch (error) {
      finish("upstream_error", { error: short(String((error as Error).message)) });
      if (!res.headersSent) this.#json(res, 502, { error: "provider_unreachable" });
      return;
    }
    const upstreamRequestId = upstream.headers["x-github-request-id"] ?? upstream.headers["x-request-id"];

    if (upstream.status !== 200) {
      let text = "";
      try {
        text = await this.#readUpstream(upstream, 1024 * 1024);
      } catch {
        // an oversized error body is reported as an empty one
      }
      finish("provider_status", { status: upstream.status, upstreamRequestId });
      res.writeHead(upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502, { "content-type": upstream.headers["content-type"] ?? "application/json" });
      res.end(text);
      return;
    }

    const contentType = upstream.headers["content-type"] ?? "";
    const servedOk = (): boolean => [...observer.models].every((model) => acceptServedModel(model, this.#config.servedModelAliases));

    if (!contentType.includes("text/event-stream")) {
      try {
        const buffer = Buffer.from(await this.#readUpstream(upstream, this.#limits.maxResponseBytes), "utf8");
        observer.feedJson(buffer);
        if (!servedOk() || observer.models.size === 0) {
          this.#violation({ kind: "served_model", seq, served: [...observer.models], expected: PINNED_MODEL });
          finish("served_model_violation", { upstreamRequestId });
          return this.#json(res, 502, { error: "served_model_violation" });
        }
        finish("complete", { status: 200, upstreamRequestId });
        res.writeHead(200, { "content-type": contentType || "application/json", "content-length": buffer.length });
        res.end(buffer);
      } catch (error) {
        finish("upstream_error", { error: short(String((error as Error).message)) });
        if (!res.headersSent) this.#json(res, 502, { error: "provider_unreachable" });
      }
      return;
    }

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    try {
      for await (const chunk of upstream.body) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        if (!observer.feedSse(buffer) || observer.bytes > this.#limits.maxResponseBytes) throw new Error("the provider's stream exceeded its bounds");
        if (!servedOk()) {
          this.#violation({ kind: "served_model", seq, served: [...observer.models], expected: PINNED_MODEL });
          controller.abort();
          finish("served_model_violation", { upstreamRequestId });
          res.destroy();
          return;
        }
        if (clientGone) break;
        if (!res.write(buffer)) await once(res, "drain");
      }
      if (clientGone) return finish("client_aborted", { upstreamRequestId });
      if (observer.models.size === 0) {
        this.#violation({ kind: "served_model_missing", seq });
        finish("served_model_violation", { upstreamRequestId });
        res.destroy();
        return;
      }
      finish(observer.done ? "complete" : "truncated", { status: 200, upstreamRequestId });
      res.end();
    } catch (error) {
      finish(clientGone ? "client_aborted" : "stream_error", { error: short(String((error as Error).message)), upstreamRequestId });
      res.destroy();
    }
  }

  async #expire(): Promise<void> {
    if (this.#closed) return;
    this.#violation({ kind: "deadline", message: "the gateway deadline passed" });
    for (const socket of this.#sockets) socket.destroy();
  }

  /** Stops accepting connections, closes open ones, and writes the final `closed` record. Idempotent. */
  async stop(): Promise<GatewaySummary> {
    if (this.#closed) return this.#summary;
    this.#closed = true;
    if (this.#deadlineTimer !== null) clearTimeout(this.#deadlineTimer);
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#http.close(() => resolve()));
    this.#https.close();
    this.#journalSafe("closed", { ...this.#summary, deniedRecorded: this.#deniedRecorded });
    this.journal.close();
    return this.#summary;
  }
}
