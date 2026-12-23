import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { Socket } from "node:net";
import { assessGatewayJournal, gatewayFindings } from "../src/repair/gateway/evidence.ts";
import { CopilotGateway, type GatewayConfig } from "../src/repair/gateway/gateway.ts";
import { inspectGatewayJournal } from "../src/repair/gateway/journal.ts";
import { acceptServedModel, classifyRoute, decideConnect, hostsFor, inspectInferenceBody, pickIdentity, PINNED_MODEL } from "../src/repair/gateway/policy.ts";
import { CopilotUpstream, readCopilotGithubToken, UpstreamError, type ClientIdentity, type Transport, type TransportRequest, type Upstream, type UpstreamResponse } from "../src/repair/gateway/upstream.ts";
import { GatewayCa } from "../src/repair/gateway/x509.ts";

// These tests run the real gateway on real loopback sockets with real TLS. Every client connection goes through the CONNECT proxy
// exactly as the worker's HTTP client does. The "provider" is a scripted fake: nothing here contacts GitHub or any model.
const root = mkdtempSync(join(tmpdir(), "redline-gateway-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const DOMAIN = "redline.test";
const HOSTS = hostsFor(DOMAIN);
const REAL_SECRET = "ghu_THISISTHEREALSECRETTOKEN0123456789";
let counter = 0;

class ScriptedUpstream implements Upstream {
  calls: { kind: "models" | "inference"; path?: string; identity: ClientIdentity; body?: Buffer }[] = [];
  served = PINNED_MODEL;
  mode: "sse" | "json" | "no_model" | "mixed" | "status" | "throw" | "hang" = "sse";
  status = 429;
  aborted = false;
  catalog = ["gpt-6-luna", "claude-sonnet-5.5", "gpt-4o"];

  async models(identity: ClientIdentity): Promise<UpstreamResponse> {
    this.calls.push({ kind: "models", identity });
    const body = JSON.stringify({ object: "list", data: this.catalog.map((id) => ({ id, name: id })) });
    return { status: 200, headers: { "content-type": "application/json" }, body: Readable.from([Buffer.from(body)]) };
  }

  async inference(path: "/chat/completions" | "/responses", identity: ClientIdentity, body: Buffer, signal: AbortSignal): Promise<UpstreamResponse> {
    this.calls.push({ kind: "inference", path, identity, body });
    if (this.mode === "throw") throw new UpstreamError("provider unreachable");
    if (this.mode === "status") return { status: this.status, headers: { "content-type": "application/json" }, body: Readable.from([Buffer.from('{"error":"rate_limited"}')]) };
    const chunk = (model: string | null, delta: unknown, finish: string | null, usage?: unknown): Buffer =>
      Buffer.from(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", ...(model ? { model } : {}), choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
    if (this.mode === "json") {
      const payload = JSON.stringify({ id: "c", object: "chat.completion", model: this.served, choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
      return { status: 200, headers: { "content-type": "application/json", "x-github-request-id": "ABCD:1234" }, body: Readable.from([Buffer.from(payload)]) };
    }
    signal.addEventListener("abort", () => {
      this.aborted = true;
    });
    const self = this;
    async function* stream(): AsyncGenerator<Buffer> {
      if (self.mode === "no_model") {
        yield chunk(null, { role: "assistant", content: "x" }, null);
        yield chunk(null, {}, "stop");
        yield Buffer.from("data: [DONE]\n\n");
        return;
      }
      yield chunk(self.served, { role: "assistant", content: "ok " }, null);
      if (self.mode === "mixed") yield chunk("claude-sonnet-5.5", { content: "switched" }, null);
      if (self.mode === "hang") {
        for (let i = 0; i < 200 && !signal.aborted; i += 1) {
          yield chunk(self.served, { content: "." }, null);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return;
      }
      yield chunk(self.served, { content: "done" }, null);
      yield chunk(self.served, {}, "stop", { prompt_tokens: 12, completion_tokens: 3 });
      yield Buffer.from("data: [DONE]\n\n");
    }
    return { status: 200, headers: { "content-type": "text/event-stream", "x-github-request-id": "ABCD:5678" }, body: Readable.from(stream()) };
  }
}

type Rig = { gateway: CopilotGateway; ca: GatewayCa; upstream: ScriptedUpstream; journalPath: string };
async function rig(options: { limits?: GatewayConfig["limits"]; now?: () => Date; responses?: boolean } = {}): Promise<Rig> {
  const ca = GatewayCa.create({ commonName: "test ca", permittedDomain: DOMAIN });
  const upstream = new ScriptedUpstream();
  const journalPath = join(root, `g${(counter += 1)}`, "gateway.journal.json");
  const gateway = await CopilotGateway.start({ repairId: `r${counter}`, domain: DOMAIN, ca, upstream, journalPath, ...(options.limits ? { limits: options.limits } : {}), ...(options.now ? { now: options.now } : {}), ...(options.responses ? { allowResponsesEndpoint: true } : {}) });
  return { gateway, ca, upstream, journalPath };
}

/** CONNECT through the proxy; resolves with the raw socket after a 200, or the refusal status. */
function connectVia(port: number, target: string): Promise<{ socket: Socket } | { status: number }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: "CONNECT", path: target });
    req.on("connect", (res, socket) => {
      if (res.statusCode === 200) resolve({ socket });
      else {
        socket.destroy();
        resolve({ status: res.statusCode ?? 0 });
      }
    });
    req.on("error", reject);
    req.end();
  });
}

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
type CallOptions = { sni?: string; abortAfterBytes?: number };
async function call(r: Rig, host: string, method: string, path: string, headers: Record<string, string> = {}, body?: string | Buffer, options: CallOptions = {}): Promise<Reply> {
  const connected = await connectVia(r.gateway.port, `${host}:443`);
  if (!("socket" in connected)) throw new Error(`CONNECT refused with ${connected.status}`);
  const tlsSocket = tlsConnect({ socket: connected.socket, servername: options.sni ?? host, ca: [r.ca.certificatePem] });
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ createConnection: () => tlsSocket, method, path, headers: { host, ...headers, ...(body ? { "content-length": String(Buffer.byteLength(body)) } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      const done = (suffix = ""): void => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") + suffix });
      res.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        if (options.abortAfterBytes !== undefined && Buffer.concat(chunks).length >= options.abortAfterBytes) {
          tlsSocket.destroy();
          done();
        }
      });
      res.on("end", () => {
        tlsSocket.destroy();
        done();
      });
      res.on("error", () => done("<aborted>"));
      res.on("aborted", () => done("<aborted>"));
    });
    req.on("error", (error) => reject(error));
    if (body) req.write(body);
    req.end();
  });
}

const CLIENT = { "user-agent": "GitHubCopilotChat/0.70.0", "editor-version": "vscode/1.142.0", "editor-plugin-version": "copilot-chat/0.70.0", "copilot-integration-id": "vscode-chat", "vscode-machineid": "m-1", "vscode-sessionid": "s-1" };

async function signIn(r: Rig): Promise<string> {
  const code = JSON.parse((await call(r, HOSTS.login, "POST", "/login/device/code", { "content-type": "application/x-www-form-urlencoded" }, "client_id=x&scope=read%3Auser")).body) as { device_code: string };
  const token = JSON.parse((await call(r, HOSTS.login, "POST", "/login/oauth/access_token", { "content-type": "application/x-www-form-urlencoded" }, `client_id=x&device_code=${code.device_code}&grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code`)).body) as { access_token: string };
  const exchange = await call(r, HOSTS.api, "GET", "/copilot_internal/v2/token", { authorization: `token ${token.access_token}`, ...CLIENT });
  assert.equal(exchange.status, 200);
  return (JSON.parse(exchange.body) as { token: string }).token;
}

const chat = (model: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ model, messages: [{ role: "user", content: "hello" }], stream: true, ...extra });
const infer = (r: Rig, session: string, body: string, headers: Record<string, string> = {}, options?: CallOptions) =>
  call(r, HOSTS.copilotApi, "POST", "/chat/completions", { authorization: `Bearer ${session}`, "content-type": "application/json", ...headers }, body, options);

describe("gateway policy (pure rules)", () => {
  it("allows CONNECT only to the three gateway hosts on 443, in exact lower-case host:port form", () => {
    for (const host of [HOSTS.login, HOSTS.api, HOSTS.copilotApi]) assert.equal(decideConnect(`${host}:443`, HOSTS).allowed, true);
    for (const target of ["models.dev:443", "api.github.com:443", "api.githubcopilot.com:443", "copilot-api.githubcopilot.com:443", `${HOSTS.api}:80`, `${HOSTS.api}:8443`, "127.0.0.1:443", "localhost:443", `user@${HOSTS.api}:443`, `${HOSTS.api.toUpperCase()}:443`, `evil.${HOSTS.api}:443`, `${HOSTS.api}.evil.com:443`, "[::1]:443", "", `${HOSTS.api}`, "x".repeat(400)]) {
      assert.equal(decideConnect(target, HOSTS).allowed, false, target);
    }
  });

  it("serves exactly six routes and denies traversal, queries, encodings and other methods", () => {
    const ok = (host: string, method: string, url: string) => classifyRoute({ host, method, url }, HOSTS, { allowResponses: false });
    assert.deepEqual(ok(HOSTS.login, "POST", "/login/device/code"), { route: "device_code" });
    assert.deepEqual(ok(HOSTS.login, "POST", "/login/oauth/access_token"), { route: "access_token" });
    assert.deepEqual(ok(HOSTS.api, "GET", "/copilot_internal/v2/token"), { route: "copilot_token" });
    assert.deepEqual(ok(HOSTS.copilotApi, "GET", "/models"), { route: "models" });
    assert.deepEqual(ok(HOSTS.copilotApi, "POST", "/chat/completions"), { route: "chat_completions" });
    assert.ok("denied" in ok(HOSTS.copilotApi, "POST", "/responses"));
    assert.deepEqual(classifyRoute({ host: HOSTS.copilotApi, method: "POST", url: "/responses" }, HOSTS, { allowResponses: true }), { route: "responses" });
    const denied: [string | undefined, string, string][] = [
      [HOSTS.copilotApi, "GET", "/chat/completions"], [HOSTS.copilotApi, "POST", "/models"], [HOSTS.copilotApi, "POST", "/chat/completions?x=1"], [HOSTS.copilotApi, "POST", "/chat/completions/"],
      [HOSTS.copilotApi, "POST", "/chat/../chat/completions"], [HOSTS.copilotApi, "POST", "//chat/completions"], [HOSTS.copilotApi, "POST", "/chat%2fcompletions"], [HOSTS.copilotApi, "POST", "/chat\\completions"],
      [HOSTS.copilotApi, "POST", "/embeddings"], [HOSTS.copilotApi, "GET", "/copilot_internal/user"], [HOSTS.api, "POST", "/copilot_internal/v2/token"], [HOSTS.login, "GET", "/login/device/code"],
      [HOSTS.api, "GET", "/user"], [HOSTS.api, "GET", "/repos/o/r"], [HOSTS.copilotApi, "DELETE", "/models"], ["api.github.com", "GET", "/copilot_internal/v2/token"], [undefined, "GET", "/models"], [HOSTS.copilotApi, "POST", "/chat/completions#x"]
    ];
    for (const [host, method, url] of denied) assert.ok("denied" in classifyRoute({ host, method, url }, HOSTS, { allowResponses: true }), `${method} ${String(host)}${url}`);
  });

  it("requires a JSON object naming exactly the pinned model", () => {
    assert.equal(inspectInferenceBody(Buffer.from(chat(PINNED_MODEL))).ok, true);
    for (const body of ["", "{", "[]", "null", '"x"', "{}", '{"model":5}', chat("gpt-6-luna-pro"), chat("GPT-6-LUNA"), chat("claude-sonnet-5.5"), chat(" gpt-6-luna")]) {
      assert.equal(inspectInferenceBody(Buffer.from(body)).ok, false, body.slice(0, 40));
    }
  });

  it("accepts only the exact served model unless an alias is configured, and passes only identity headers", () => {
    assert.equal(acceptServedModel(PINNED_MODEL), true);
    for (const served of ["gpt-6-luna-2026-01-01", "claude-sonnet-5.5", "gpt-6.1-sol", "", "gpt-6-lun"]) assert.equal(acceptServedModel(served), false, served);
    assert.equal(acceptServedModel("gpt-6-luna-2026-01-01", ["gpt-6-luna-2026-01-01"]), true);
    const identity = pickIdentity({ authorization: "Bearer x", cookie: "c", "editor-version": "vscode/1", "user-agent": "ua", "x-forwarded-for": "1.2.3.4", "vscode-machineid": "m\nx" });
    assert.deepEqual(identity, { "user-agent": "ua", "editor-version": "vscode/1" });
  });
});

describe("gateway end to end (real sockets, real TLS, scripted provider)", () => {
  it("serves the whole sign-in and one model exchange with placeholders, and the journal corroborates it", async () => {
    const r = await rig();
    try {
      const session = await signIn(r);
      const models = JSON.parse((await call(r, HOSTS.copilotApi, "GET", "/models", { authorization: `Bearer ${session}`, ...CLIENT })).body) as { data: { id: string }[] };
      assert.deepEqual(models.data.map((m) => m.id), [PINNED_MODEL], "the catalog is filtered to the pinned model");
      const reply = await infer(r, session, chat(PINNED_MODEL), CLIENT);
      assert.equal(reply.status, 200);
      assert.match(reply.body, /\[DONE\]/);
      await r.gateway.stop();
      const evidence = assessGatewayJournal(r.journalPath);
      assert.equal(evidence.state, "ok");
      const findings = gatewayFindings(evidence, { worker: { attempts: 1, servedModels: [PINNED_MODEL] } });
      assert.deepEqual(findings.problems, []);
      assert.equal(findings.corroborated, true);
      assert.ok(findings.limitations.length >= 3, "the limitations are always reported");
      assert.equal(inspectGatewayJournal(r.journalPath).status, "ok");
      assert.deepEqual(r.upstream.calls.map((c) => c.kind), ["models", "inference"]);
    } finally {
      await r.gateway.stop();
    }
  });

  it("forwards only the worker's client-identity headers upstream, never its credentials", async () => {
    const r = await rig();
    try {
      const session = await signIn(r);
      await infer(r, session, chat(PINNED_MODEL), { ...CLIENT, cookie: "secret=1", "x-forwarded-for": "9.9.9.9", "proxy-authorization": "Basic x" });
      const identity = (r.upstream.calls.find((c) => c.kind === "inference") as { identity: ClientIdentity }).identity;
      assert.deepEqual(Object.keys(identity).sort(), ["copilot-integration-id", "editor-plugin-version", "editor-version", "user-agent", "vscode-machineid", "vscode-sessionid"]);
      for (const value of Object.values(identity)) assert.ok(!/secret|Basic|Bearer|token/i.test(value));
    } finally {
      await r.gateway.stop();
    }
  });

  it("never lets the CA key or a credential value appear in the journal, and never returns the real credential", async () => {
    const r = await rig();
    try {
      const everything: string[] = [];
      const code = await call(r, HOSTS.login, "POST", "/login/device/code", {}, "client_id=x");
      everything.push(code.body, JSON.stringify(code.headers));
      const device = (JSON.parse(code.body) as { device_code: string }).device_code;
      const token = await call(r, HOSTS.login, "POST", "/login/oauth/access_token", {}, `device_code=${device}`);
      everything.push(JSON.stringify(token.headers));
      const placeholder = (JSON.parse(token.body) as { access_token: string }).access_token;
      const exchange = await call(r, HOSTS.api, "GET", "/copilot_internal/v2/token", { authorization: `token ${placeholder}`, ...CLIENT });
      const session = (JSON.parse(exchange.body) as { token: string }).token;
      everything.push(JSON.stringify(exchange.headers));
      everything.push((await infer(r, session, chat(PINNED_MODEL), CLIENT)).body);
      await r.gateway.stop();
      const journalText = readFileSync(r.journalPath, "utf8");
      for (const secret of [REAL_SECRET, placeholder, session, device]) assert.ok(!journalText.includes(secret), "no credential value is journaled, only a short digest");
      assert.ok(!/PRIVATE KEY/.test(journalText));
      for (const text of everything) assert.ok(!text.includes(REAL_SECRET) && !/PRIVATE KEY/.test(text));
    } finally {
      await r.gateway.stop();
    }
  });

  it("refuses every CONNECT target that is not a gateway host, journals the refusals, and forwards nothing", async () => {
    const r = await rig();
    try {
      for (const target of ["models.dev:443", "api.github.com:443", "api.githubcopilot.com:443", "1.1.1.1:443", `${HOSTS.api}:80`, "telemetry.example.com:443"]) {
        assert.deepEqual(await connectVia(r.gateway.port, target), { status: 403 }, target);
      }
      await r.gateway.stop();
      const evidence = assessGatewayJournal(r.journalPath);
      assert.ok(evidence.state === "ok" && evidence.deniedCount === 6);
      assert.ok(evidence.state === "ok" && evidence.deniedTargets.includes("models.dev:443"));
      assert.equal(r.upstream.calls.length, 0);
    } finally {
      await r.gateway.stop();
    }
  });

  it("is a CONNECT-only proxy: plain HTTP requests to its port are refused", async () => {
    const r = await rig();
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port: r.gateway.port, method: "GET", path: "http://api.github.com/user" }, (res) => resolve(res.statusCode ?? 0));
        req.on("error", reject);
        req.end();
      });
      assert.equal(status, 405);
    } finally {
      await r.gateway.stop();
    }
  });

  it("answers 404 for routes it does not serve and 421 when the Host header disagrees with the TLS server name", async () => {
    const r = await rig();
    try {
      const session = await signIn(r);
      assert.equal((await call(r, HOSTS.copilotApi, "GET", "/copilot_internal/user", { authorization: `Bearer ${session}` })).status, 404);
      assert.equal((await call(r, HOSTS.copilotApi, "POST", "/embeddings", { authorization: `Bearer ${session}` }, "{}")).status, 404);
      assert.equal((await call(r, HOSTS.api, "GET", "/repos/o/r", { authorization: `Bearer ${session}` })).status, 404);
      const misdirected = await call(r, HOSTS.api, "POST", "/chat/completions", { host: HOSTS.copilotApi, authorization: `Bearer ${session}` }, chat(PINNED_MODEL));
      assert.equal(misdirected.status, 421);
      assert.equal(r.upstream.calls.filter((c) => c.kind === "inference").length, 0);
    } finally {
      await r.gateway.stop();
    }
  });

  it("rejects wrong, missing, premature and expired credentials", async () => {
    let clock = Date.now();
    const r = await rig({ now: () => new Date(clock) });
    try {
      assert.equal((await call(r, HOSTS.api, "GET", "/copilot_internal/v2/token", { authorization: "token gho_guess", ...CLIENT })).status, 401, "before sign-in");
      const session = await signIn(r);
      assert.equal((await infer(r, "rlgw_guess", chat(PINNED_MODEL))).status, 401);
      assert.equal((await call(r, HOSTS.copilotApi, "POST", "/chat/completions", { "content-type": "application/json" }, chat(PINNED_MODEL))).status, 401);
      assert.equal((await call(r, HOSTS.api, "GET", "/copilot_internal/v2/token", { authorization: `token ${REAL_SECRET}`, ...CLIENT })).status, 401, "a real-looking token is not the placeholder");
      assert.equal((await infer(r, session, chat(PINNED_MODEL))).status, 200);
      clock += 31 * 60_000;
      assert.equal((await infer(r, session, chat(PINNED_MODEL))).status, 401, "the session token expires");
    } finally {
      await r.gateway.stop();
    }
  });

  it("allows the device sign-in once only and issues one placeholder", async () => {
    const r = await rig();
    try {
      const first = await call(r, HOSTS.login, "POST", "/login/device/code", {}, "client_id=x");
      assert.equal(first.status, 200);
      assert.equal((await call(r, HOSTS.login, "POST", "/login/device/code", {}, "client_id=x")).status, 403);
      const wrong = JSON.parse((await call(r, HOSTS.login, "POST", "/login/oauth/access_token", {}, "device_code=nope")).body) as { error?: string };
      assert.equal(wrong.error, "expired_token");
      const device = (JSON.parse(first.body) as { device_code: string }).device_code;
      assert.ok((JSON.parse((await call(r, HOSTS.login, "POST", "/login/oauth/access_token", {}, `device_code=${device}`)).body) as { access_token?: string }).access_token);
      const again = JSON.parse((await call(r, HOSTS.login, "POST", "/login/oauth/access_token", {}, `device_code=${device}`)).body) as { error?: string };
      assert.equal(again.error, "expired_token");
    } finally {
      await r.gateway.stop();
    }
  });

  it("refuses any model other than the pinned one before anything is forwarded, and the cross-check still accounts for the attempt", async () => {
    const r = await rig();
    try {
      const session = await signIn(r);
      for (const model of ["claude-sonnet-5.5", "gpt-4o", "gpt-6.1-sol", "gpt-6-luna-pro", "GPT-6-LUNA"]) {
        const reply = await infer(r, session, chat(model), CLIENT);
        assert.equal(reply.status, 403, model);
        assert.match(reply.body, /model_not_permitted/);
      }
      assert.equal((await infer(r, session, "not json")).status, 400);
      assert.equal(r.upstream.calls.filter((c) => c.kind === "inference").length, 0, "nothing was forwarded");
      await r.gateway.stop();
      const evidence = assessGatewayJournal(r.journalPath);
      assert.ok(evidence.state === "ok" && evidence.inference.deniedInference === 6);
      const findings = gatewayFindings(evidence, { worker: { attempts: 6 } });
      assert.ok(findings.problems.some((p) => /gateway_no_inference/.test(p)), "attempts alone are not a repair");
      assert.ok(!findings.problems.some((p) => /contradicts/.test(p)), "the worker's count matches refused attempts");
    } finally {
      await r.gateway.stop();
    }
  });

  it("aborts a stream, records a violation and refuses corroboration when the provider falls back to another model", async () => {
    for (const mode of ["sse", "mixed"] as const) {
      const r = await rig();
      try {
        r.upstream.mode = mode;
        if (mode === "sse") r.upstream.served = "claude-sonnet-5.5";
        const session = await signIn(r);
        // The gateway destroys the connection, so the client sees a hang-up or a truncated stream, never a completed response.
        const reply = await infer(r, session, chat(PINNED_MODEL), CLIENT).catch((): Reply => ({ status: 0, headers: {}, body: "<hang-up>" }));
        assert.ok(!/\[DONE\]/.test(reply.body), `${mode}: the worker never receives a completed response from the wrong model`);
        assert.ok(!reply.body.includes("switched"), "no content after a model switch is forwarded");
        await r.gateway.stop();
        const findings = gatewayFindings(assessGatewayJournal(r.journalPath), { worker: { attempts: 1 } });
        assert.equal(findings.corroborated, false, mode);
        assert.ok(findings.problems.some((p) => /gateway_violation|gateway_wrong_served_model/.test(p)), `${mode}: ${findings.problems.join("; ")}`);
        assert.equal(r.gateway.summary.violations, 1);
      } finally {
        await r.gateway.stop();
      }
    }
  });

  it("rejects a response that names no served model, streamed or not", async () => {
    const streamed = await rig();
    try {
      streamed.upstream.mode = "no_model";
      const session = await signIn(streamed);
      await infer(streamed, session, chat(PINNED_MODEL), CLIENT);
      await streamed.gateway.stop();
      const findings = gatewayFindings(assessGatewayJournal(streamed.journalPath), { worker: { attempts: 1 } });
      assert.equal(findings.corroborated, false);
      assert.ok(findings.problems.some((p) => /gateway_violation|gateway_missing_served_model/.test(p)));
    } finally {
      await streamed.gateway.stop();
    }
    const json = await rig();
    try {
      json.upstream.mode = "json";
      json.upstream.served = "gpt-4o";
      const session = await signIn(json);
      const reply = await infer(json, session, chat(PINNED_MODEL, { stream: false }), CLIENT);
      assert.equal(reply.status, 502);
      assert.match(reply.body, /served_model_violation/);
    } finally {
      await json.gateway.stop();
    }
  });

  it("handles a non-streamed response and records the provider's own request id", async () => {
    const r = await rig();
    try {
      r.upstream.mode = "json";
      const session = await signIn(r);
      assert.equal((await infer(r, session, chat(PINNED_MODEL, { stream: false }), CLIENT)).status, 200);
      await r.gateway.stop();
      const journal = inspectGatewayJournal(r.journalPath);
      assert.ok(journal.status === "ok" && journal.records.some((rec) => rec.kind === "exchange_completed" && rec.data.upstreamRequestId === "ABCD:1234" && rec.data.outcome === "complete"));
    } finally {
      await r.gateway.stop();
    }
  });

  it("accounts for provider failures, retries and a worker that aborts, and aborts the upstream request", async () => {
    const r = await rig();
    try {
      const session = await signIn(r);
      r.upstream.mode = "status";
      assert.equal((await infer(r, session, chat(PINNED_MODEL), CLIENT)).status, 429);
      r.upstream.mode = "throw";
      assert.equal((await infer(r, session, chat(PINNED_MODEL), CLIENT)).status, 502);
      r.upstream.mode = "sse";
      assert.equal((await infer(r, session, chat(PINNED_MODEL), CLIENT)).status, 200);
      r.upstream.mode = "hang";
      await infer(r, session, chat(PINNED_MODEL), CLIENT, { abortAfterBytes: 200 });
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(r.upstream.aborted, true, "the upstream request is aborted when the worker goes away");
      await r.gateway.stop();
      const evidence = assessGatewayJournal(r.journalPath);
      assert.ok(evidence.state === "ok");
      if (evidence.state === "ok") {
        assert.equal(evidence.inference.started, 4);
        assert.equal(evidence.inference.completedOk, 1);
        assert.deepEqual(evidence.inference.otherOutcomes, { provider_status: 1, upstream_error: 1, client_aborted: 1 });
      }
      const findings = gatewayFindings(evidence, { worker: { attempts: 4 } });
      assert.equal(findings.corroborated, true, findings.problems.join("; "));
      assert.ok(findings.notes.some((note) => /non-complete exchanges/.test(note)));
    } finally {
      await r.gateway.stop();
    }
  });

  it("enforces the request budget, body limit and connection limit", async () => {
    const r = await rig({ limits: { maxInferenceRequests: 2, maxRequestBytes: 4096, maxSockets: 2 } });
    try {
      const session = await signIn(r);
      assert.equal((await infer(r, session, chat(PINNED_MODEL), CLIENT)).status, 200);
      assert.equal((await infer(r, session, chat(PINNED_MODEL), CLIENT)).status, 200);
      assert.equal((await infer(r, session, chat(PINNED_MODEL), CLIENT)).status, 429, "budget exhausted");
      const big = await infer(r, session, chat(PINNED_MODEL, { filler: "x".repeat(10_000) }), CLIENT).catch(() => ({ status: 0 }));
      assert.ok([413, 400, 429, 0].includes(big.status));
      const open: Socket[] = [];
      let refused = 0;
      for (let i = 0; i < 4; i += 1) {
        const outcome = await connectVia(r.gateway.port, `${HOSTS.copilotApi}:443`);
        if ("socket" in outcome) open.push(outcome.socket);
        else refused += 1;
      }
      assert.ok(refused >= 2, `connections beyond the limit are refused (${refused})`);
      for (const socket of open) socket.destroy();
    } finally {
      await r.gateway.stop();
    }
  });

  it("bounds the journal under a flood of refused requests, and never corroborates inexact counts", async () => {
    const r = await rig({ limits: { maxDeniedRecords: 20 } });
    try {
      for (let i = 0; i < 60; i += 1) await connectVia(r.gateway.port, `flood${i}.example.com:443`);
      await r.gateway.stop();
      const inspection = inspectGatewayJournal(r.journalPath);
      assert.ok(inspection.status === "ok" && inspection.records.length < 40);
      assert.equal(r.gateway.summary.connectsDenied, 60);
      assert.ok(gatewayFindings(assessGatewayJournal(r.journalPath)).problems.some((p) => /denied_records_truncated/.test(p)));
    } finally {
      await r.gateway.stop();
    }
  });
});

describe("gateway evidence integrity and crash behaviour", () => {
  it("reports an absent, edited, truncated, unclosed or half-finished journal as not corroborated", async () => {
    assert.ok(gatewayFindings(assessGatewayJournal(undefined)).problems.some((p) => /absent/.test(p)));

    // A supervisor that dies mid-exchange: a copy of the journal taken while a request is in flight has a start and no completion.
    const live = await rig();
    live.upstream.mode = "hang";
    const session = await signIn(live);
    const inFlight = infer(live, session, chat(PINNED_MODEL), CLIENT, { abortAfterBytes: 100_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const crashCopy = join(root, "crash.journal.json");
    writeFileSync(crashCopy, readFileSync(live.journalPath, "utf8"));
    const crashed = gatewayFindings(assessGatewayJournal(crashCopy), { worker: { attempts: 1 } });
    assert.equal(crashed.corroborated, false);
    assert.ok(crashed.problems.some((p) => /gateway_not_closed/.test(p)));
    assert.ok(crashed.problems.some((p) => /gateway_incomplete_exchange/.test(p)));
    await live.gateway.stop();
    await inFlight.catch(() => undefined);

    const r = await rig();
    try {
      const sessionTwo = await signIn(r);
      await infer(r, sessionTwo, chat(PINNED_MODEL), CLIENT);
      await r.gateway.stop();
      assert.equal(gatewayFindings(assessGatewayJournal(r.journalPath), { worker: { attempts: 1 } }).corroborated, true);

      const tampered = JSON.parse(readFileSync(r.journalPath, "utf8")) as { records: { kind: string; data: Record<string, unknown> }[] };
      const completed = tampered.records.find((rec) => rec.kind === "exchange_completed") as { data: Record<string, unknown> };
      completed.data.servedModels = ["claude-sonnet-5.5"];
      const editedPath = join(root, "edited.journal.json");
      writeFileSync(editedPath, JSON.stringify(tampered));
      assert.equal(assessGatewayJournal(editedPath).state, "corrupt", "an edited record breaks the chain");

      const removed = JSON.parse(readFileSync(r.journalPath, "utf8")) as { records: unknown[] };
      removed.records.splice(3, 1);
      const removedPath = join(root, "removed.journal.json");
      writeFileSync(removedPath, JSON.stringify(removed));
      assert.equal(assessGatewayJournal(removedPath).state, "corrupt", "a removed record breaks the chain");

      const truncated = join(root, "truncated.journal.json");
      writeFileSync(truncated, readFileSync(r.journalPath, "utf8").slice(0, 300));
      assert.equal(assessGatewayJournal(truncated).state, "corrupt");

      const stray = join(root, "stray.journal.json");
      writeFileSync(stray, readFileSync(r.journalPath, "utf8"));
      writeFileSync(`${stray}.tmp`, "{}");
      assert.ok(gatewayFindings(assessGatewayJournal(stray), { worker: { attempts: 1 } }).problems.some((p) => /write_interrupted/.test(p)));
    } finally {
      await r.gateway.stop();
    }
  });

  it("contradicts a worker that reports a different number of provider requests than the gateway saw", async () => {
    const r = await rig();
    try {
      const session = await signIn(r);
      await infer(r, session, chat(PINNED_MODEL), CLIENT);
      await infer(r, session, chat(PINNED_MODEL), CLIENT);
      await r.gateway.stop();
      const evidence = assessGatewayJournal(r.journalPath);
      assert.equal(gatewayFindings(evidence, { worker: { attempts: 2 } }).corroborated, true);
      for (const claimed of [1, 3, 0, null]) {
        const findings = gatewayFindings(evidence, { worker: { attempts: claimed } });
        assert.equal(findings.corroborated, false, String(claimed));
        assert.ok(findings.problems.some((p) => /worker_report/.test(p)), String(claimed));
      }
      assert.ok(gatewayFindings(evidence, { worker: { attempts: 2, servedModels: ["claude-sonnet-5.5"] } }).problems.some((p) => /worker_reports_other_model/.test(p)));
    } finally {
      await r.gateway.stop();
    }
  });

  it("does not corroborate a journal recorded for a different provider or model", async () => {
    const r = await rig();
    try {
      const session = await signIn(r);
      await infer(r, session, chat(PINNED_MODEL), CLIENT);
      await r.gateway.stop();
      const evidence = assessGatewayJournal(r.journalPath);
      assert.ok(evidence.state === "ok");
      const swapped = evidence.state === "ok" ? { ...evidence, header: { ...evidence.header, pinned: { provider: "anthropic", model: "claude-sonnet-5.5" } } } : evidence;
      assert.ok(gatewayFindings(swapped, { worker: { attempts: 1 } }).problems.some((p) => /gateway_not_pinned/.test(p)));
    } finally {
      await r.gateway.stop();
    }
  });
});

describe("CopilotUpstream (real implementation, injected transport)", () => {
  type Seen = TransportRequest & { text?: string };
  const exchange = (overrides: { token?: string; api?: string } = {}) =>
    JSON.stringify({ token: overrides.token ?? "tid=abc;exp=1", expires_at: Math.floor(Date.now() / 1000) + 1800, endpoints: { api: overrides.api ?? "https://api.individual.githubcopilot.com" } });
  const response = (status: number, body: string, headers: Record<string, string> = { "content-type": "application/json" }): UpstreamResponse => ({ status, headers, body: Readable.from([Buffer.from(body)]) });

  function build(handler: (req: Seen, index: number) => UpstreamResponse | Promise<UpstreamResponse>) {
    const seen: Seen[] = [];
    const transport: Transport = async (req) => {
      seen.push({ ...req, ...(req.body ? { text: req.body.toString("utf8") } : {}) });
      return handler(req, seen.length - 1);
    };
    return { upstream: new CopilotUpstream({ githubToken: () => REAL_SECRET, transport }), seen };
  }
  const signal = new AbortController().signal;
  const identity = { "user-agent": "ua", "editor-version": "vscode/1.142.0", "copilot-integration-id": "vscode-chat" };

  it("exchanges the long-lived token for a short-lived one using the worker's client identity, then calls the API with it", async () => {
    const { upstream, seen } = build((_req, index) => (index === 0 ? response(200, exchange()) : response(200, '{"data":[]}')));
    const out = await upstream.models(identity, signal);
    assert.equal(out.status, 200);
    assert.equal(seen[0]?.url.toString(), "https://api.github.com/copilot_internal/v2/token");
    assert.equal(seen[0]?.headers.authorization, `token ${REAL_SECRET}`);
    assert.equal(seen[0]?.headers["editor-version"], "vscode/1.142.0");
    assert.equal(seen[1]?.url.toString(), "https://api.individual.githubcopilot.com/models");
    assert.equal(seen[1]?.headers.authorization, "Bearer tid=abc;exp=1");
    assert.ok(!Object.values(seen[1]?.headers ?? {}).some((value) => value.includes(REAL_SECRET)), "the long-lived token is never sent to the API host");
  });

  it("caches the short-lived token and refreshes it once, even under concurrent calls", async () => {
    let exchanges = 0;
    const { upstream } = build((req) => {
      if (req.url.pathname === "/copilot_internal/v2/token") {
        exchanges += 1;
        return response(200, exchange({ token: `tid=token-${exchanges}-padding` }));
      }
      return response(200, "{}");
    });
    await Promise.all([upstream.models(identity, signal), upstream.models(identity, signal), upstream.inference("/chat/completions", identity, Buffer.from("{}"), signal)]);
    await upstream.models(identity, signal);
    assert.equal(exchanges, 1);
  });

  it("refuses an API host outside the provider's domain, a plain-HTTP host, one with credentials, and a lookalike", async () => {
    for (const api of ["https://evil.example.com", "http://api.githubcopilot.com", "https://user:pw@api.githubcopilot.com", "https://api.githubcopilot.com.evil.com", "https://githubcopilot.com.evil.com", "not a url"]) {
      const { upstream, seen } = build(() => response(200, exchange({ api })));
      await assert.rejects(() => upstream.models(identity, signal), /./, api);
      assert.equal(seen.length, 1, `${api}: nothing was sent to the named host`);
    }
  });

  it("treats a redirect, an error, a malformed exchange and an oversized body as failures, and never follows a redirect", async () => {
    const replies = [response(302, "", { location: "https://evil.example.com" }), response(401, '{"message":"Bad credentials"}'), response(200, "<html>"), response(200, '{"token":"x"}'), response(200, JSON.stringify({ token: "a".repeat(10), expires_at: "soon", endpoints: { api: "https://api.githubcopilot.com" } }))];
    for (const reply of replies) {
      const { upstream, seen } = build(() => reply);
      await assert.rejects(() => upstream.models(identity, signal));
      assert.equal(seen.length, 1);
    }
    const huge = build(() => ({ status: 200, headers: {}, body: Readable.from([Buffer.alloc(300 * 1024, 0x61)]) }));
    await assert.rejects(() => huge.upstream.models(identity, signal), /too large/);
  });

  it("sends only allowlisted identity headers and stays on the API origin", async () => {
    const { upstream, seen } = build((_req, index) => (index === 0 ? response(200, exchange()) : response(200, "{}")));
    await upstream.inference("/chat/completions", { ...identity, authorization: "Bearer attacker", cookie: "c", "x-forwarded-for": "1.1.1.1" } as ClientIdentity, Buffer.from('{"model":"gpt-6-luna"}'), signal);
    const sent = seen[1] as Seen;
    assert.equal(sent.url.origin, "https://api.individual.githubcopilot.com");
    assert.deepEqual(Object.keys(sent.headers).sort(), ["accept", "authorization", "content-type", "copilot-integration-id", "editor-version", "user-agent"]);
    assert.notEqual(sent.headers.authorization, "Bearer attacker");
  });

  it("reads only the github_token field of an account file, with strict validation", () => {
    const file = join(root, "account.json");
    writeFileSync(file, JSON.stringify({ github_token: "gho_abcdefghijklmnopqrstuvwxyz0123456789", copilot_token: "short-lived", api_endpoint: "x" }));
    assert.equal(readCopilotGithubToken(file), "gho_abcdefghijklmnopqrstuvwxyz0123456789");
    for (const content of ['{"github_token":"short"}', '{"github_token":"gho_abc def ghi jkl mno pqr stu"}', '{"copilot_token":"only"}', "not json", JSON.stringify({ github_token: "a".repeat(300) })]) {
      writeFileSync(file, content);
      assert.throws(() => readCopilotGithubToken(file));
    }
    assert.throws(() => readCopilotGithubToken(root));
  });
});
