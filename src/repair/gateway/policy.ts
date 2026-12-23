import { timingSafeEqual } from "node:crypto";

/**
 * Pure routing and validation rules for the Copilot gateway: which hosts a worker may CONNECT to, which (host, method, path)
 * triples are served, and what an inference request may contain. Everything not listed here is denied.
 */
export const PINNED_PROVIDER = "github_copilot";
export const PINNED_MODEL = "gpt-6-luna";

export type GatewayHosts = { login: string; api: string; copilotApi: string };
export const hostsFor = (domain: string): GatewayHosts => ({ login: domain, api: `api.${domain}`, copilotApi: `copilot-api.${domain}` });

export type RouteName = "device_code" | "access_token" | "copilot_token" | "models" | "chat_completions" | "responses";

export type ConnectDecision = { allowed: true; host: string } | { allowed: false; reason: string };

/** `host:443` for exactly one of the gateway's own names. Anything else (another host, port, userinfo, an IP literal) is refused. */
export function decideConnect(target: string, hosts: GatewayHosts): ConnectDecision {
  if (typeof target !== "string" || target.length === 0 || target.length > 300) return { allowed: false, reason: "invalid connect target" };
  const match = /^([a-z0-9.-]+):(\d{1,5})$/.exec(target);
  if (match === null) return { allowed: false, reason: "connect target is not host:port in lower case" };
  const [, host, port] = match as unknown as [string, string, string];
  if (port !== "443") return { allowed: false, reason: `port ${port} is not permitted` };
  if (host !== hosts.login && host !== hosts.api && host !== hosts.copilotApi) return { allowed: false, reason: `host ${host} is not a gateway host` };
  return { allowed: true, host };
}

export type RouteDecision = { route: RouteName } | { denied: string };

export function classifyRoute(input: { host: string | undefined; method: string | undefined; url: string | undefined }, hosts: GatewayHosts, options: { allowResponses: boolean }): RouteDecision {
  const { host, method, url } = input;
  if (host === undefined || method === undefined || url === undefined) return { denied: "incomplete request" };
  if (!url.startsWith("/") || url.startsWith("//") || /[?#\\%]/.test(url) || url.length > 200) return { denied: "unsupported request target" };
  const key = `${method} ${host}${url}`;
  switch (key) {
    case `POST ${hosts.login}/login/device/code`:
      return { route: "device_code" };
    case `POST ${hosts.login}/login/oauth/access_token`:
      return { route: "access_token" };
    case `GET ${hosts.api}/copilot_internal/v2/token`:
      return { route: "copilot_token" };
    case `GET ${hosts.copilotApi}/models`:
      return { route: "models" };
    case `POST ${hosts.copilotApi}/chat/completions`:
      return { route: "chat_completions" };
    case `POST ${hosts.copilotApi}/responses`:
      return options.allowResponses ? { route: "responses" } : { denied: "the responses endpoint is not enabled" };
    default:
      return { denied: `${method} ${host}${url} is not a served route` };
  }
}

export type InferenceBody = { ok: true; model: string; stream: boolean } | { ok: false; status: number; code: string; reason: string };

/** An inference request must be a JSON object that asks for exactly the pinned model. */
export function inspectInferenceBody(body: Buffer): InferenceBody {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return { ok: false, status: 400, code: "invalid_json", reason: "the request body is not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false, status: 400, code: "invalid_body", reason: "the request body is not a JSON object" };
  const model = (parsed as Record<string, unknown>).model;
  if (typeof model !== "string") return { ok: false, status: 400, code: "model_missing", reason: "the request does not name a model" };
  if (model !== PINNED_MODEL) return { ok: false, status: 403, code: "model_not_permitted", reason: `only ${PINNED_MODEL} is permitted` };
  const stream = (parsed as Record<string, unknown>).stream;
  return { ok: true, model, stream: stream !== false };
}

/** Header names the gateway lets through to the provider, taken from the worker's own client identity. Values are length-bounded ASCII. */
export const IDENTITY_HEADERS = ["user-agent", "editor-version", "editor-plugin-version", "copilot-integration-id", "openai-intent", "x-initiator", "vscode-machineid", "vscode-sessionid"] as const;

export function pickIdentity(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const identity: Record<string, string> = {};
  for (const name of IDENTITY_HEADERS) {
    const value = headers[name];
    if (typeof value === "string" && value.length > 0 && value.length <= 256 && /^[\x20-\x7e]+$/.test(value)) identity[name] = value;
  }
  return identity;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Whether a model name reported by the provider is the pinned model (or an explicitly configured alias). Exact match only by default. */
export function acceptServedModel(served: string, aliases: readonly string[] = []): boolean {
  return served === PINNED_MODEL || aliases.includes(served);
}
