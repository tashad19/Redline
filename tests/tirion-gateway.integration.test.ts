import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { buildContainerWorkerLaunch, containerTirionEnv, verifyContainerLaunchSpec } from "../src/repair/container-launch.ts";
import { assessGatewayJournal, gatewayFindings } from "../src/repair/gateway/evidence.ts";
import { CopilotGateway } from "../src/repair/gateway/gateway.ts";
import type { ClientIdentity, Upstream, UpstreamResponse } from "../src/repair/gateway/upstream.ts";
import { GatewayCa } from "../src/repair/gateway/x509.ts";
import { addRuntimeFile, buildContainerEnv, prepareWorkerLayout, removeWorkerLayout, runWorkerInContainer, type WorkerLayout } from "../src/repair/sandbox.ts";
import { assessResultFile } from "../src/repair/run-evidence.ts";
import { buildTirionSettings, WORKER_MODEL } from "../src/repair/settings.ts";
import { signInWorkerHome } from "../src/repair/worker-signin.ts";
import { aclGrant, ensureNativeHelper, startPipeBridge, type NativeHelper, type PipeBridge } from "../src/repair/winnative.ts";

// OPT-IN integration test with the REAL installed Tirion binary and a SCRIPTED provider. No real credential is read, no real GitHub
// or model host is contacted and no cost is incurred: the gateway's upstream is a local fake. Set REDLINE_TIRION_INTEGRATION=0 to skip.
//
// It establishes two things:
//   1. Tirion works end to end against the supervisor's gateway with placeholder credentials only (supervisor-run, no container).
//   2. Tirion CANNOT run inside the Windows AppContainer on this host: it gives its private state a user-only DACL that the
//      container's access check (which also needs its package SID) can never satisfy. That test records the symptom so a future
//      Tirion release that fixes it is noticed.
const LOCAL = process.env.LOCALAPPDATA ?? "";
const TIRION = process.env.REDLINE_TIRION_EXE ?? `${LOCAL}\\Programs\\Tirion\\tirion.exe`;
const enabled = process.platform === "win32" && LOCAL !== "" && existsSync(TIRION) && process.env.REDLINE_TIRION_INTEGRATION !== "0";
const DOMAIN = "redline.test";

class ScriptedProvider implements Upstream {
  requests: { path: string; body: string; identity: ClientIdentity }[] = [];
  async models(): Promise<UpstreamResponse> {
    const body = JSON.stringify({
      object: "list",
      data: [{ id: "gpt-6-luna", name: "GPT-6 Luna", object: "model", vendor: "OpenAI", version: "gpt-6-luna", preview: false, model_picker_enabled: true, policy: { state: "enabled" }, supported_endpoints: ["/chat/completions"], capabilities: { family: "gpt-6", type: "chat", limits: { max_context_window_tokens: 400000, max_output_tokens: 32000, max_prompt_tokens: 368000 }, supports: { streaming: true, tool_calls: true, parallel_tool_calls: true } } }]
    });
    return { status: 200, headers: { "content-type": "application/json" }, body: Readable.from([Buffer.from(body)]) };
  }
  async inference(path: "/chat/completions" | "/responses", identity: ClientIdentity, body: Buffer): Promise<UpstreamResponse> {
    this.requests.push({ path, body: body.toString("utf8"), identity });
    const chunk = (delta: unknown, finish: string | null, usage?: unknown): Buffer =>
      Buffer.from(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "gpt-6-luna", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
    const parts = [chunk({ role: "assistant", content: "ok from the " }, null), chunk({ content: "scripted provider" }, null), chunk({}, "stop", { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }), Buffer.from("data: [DONE]\n\n")];
    return { status: 200, headers: { "content-type": "text/event-stream", "x-github-request-id": "SCRIPTED:1" }, body: Readable.from(parts) };
  }
}

// The layout must not sit inside any git checkout (Tirion would adopt the enclosing checkout as its workspace), so it is created
// under the real user temp directory regardless of the TEMP the test run uses.
const base = enabled ? mkdtempSync(join(LOCAL, "Temp", "redline-tirion-int-")) : "";
let helper: NativeHelper;
let layout: WorkerLayout;
let gateway: CopilotGateway;
let bridge: PipeBridge;
let provider: ScriptedProvider;
let ca: GatewayCa;
let journalPath = "";
let tirionCopy = "";
let settingsFile = "";
let caFile = "";
let realAccountStamp = "";
const pipeName = `redline-pipe-${randomBytes(16).toString("hex")}`;
const placeholderCredentialId = `TIRION_CREDENTIAL_${randomBytes(16).toString("hex").toUpperCase()}`;

const realAccountDir = (): string => `${LOCAL}\\Tirion\\auth\\accounts\\github_copilot`;
const stamp = (): string => {
  try {
    return readdirSync(realAccountDir()).map((name) => `${name}:${statSync(join(realAccountDir(), name)).mtimeMs}`).join("|");
  } catch {
    return "none";
  }
};

before(async () => {
  if (!enabled) return;
  process.env.GITHUB_TOKEN = "canary-github-token-must-not-reach-the-worker";
  process.env.SONAR_TOKEN = "canary-sonar-token-must-not-reach-the-worker";
  realAccountStamp = stamp();
  helper = ensureNativeHelper();
  layout = prepareWorkerLayout(helper, { base, repairId: `tirion-int-${process.pid}` });
  ca = GatewayCa.create({ commonName: "Redline integration CA", permittedDomain: DOMAIN });
  provider = new ScriptedProvider();
  journalPath = join(layout.supervisorDir, "gateway.journal.json");
  // The placeholder session token must outlive the run: a worker cannot rewrite its own credential file.
  gateway = await CopilotGateway.start({ repairId: layout.repairId, domain: DOMAIN, ca, upstream: provider, journalPath, limits: { sessionLifetimeMs: 55 * 60_000 } });
  bridge = await startPipeBridge(helper, { pipeName, containerSid: layout.containerSid, tcpPort: gateway.port });
  tirionCopy = join(layout.runtimeDir, "tirion.exe");
  copyFileSync(TIRION, tirionCopy);
  caFile = join(layout.runtimeDir, "gateway-ca.pem");
  writeFileSync(caFile, ca.certificatePem);
  settingsFile = join(layout.runtimeDir, "tirion-settings.toml");
  writeFileSync(settingsFile, buildTirionSettings({ provider: { profileName: "github_copilot", service: "github_copilot", credentialId: placeholderCredentialId, credentialScope: "user", credentialSource: "oauth", modelProfile: "redline-gpt-6-luna", baseModel: WORKER_MODEL }, editable: ["src/eta.ts"] }));
  mkdirSync(join(layout.scratchDir, "src"), { recursive: true });
  writeFileSync(join(layout.scratchDir, "src", "eta.ts"), "export const eta = 1;\n");
  mkdirSync(join(layout.homeDir, "out"), { recursive: true });
  addRuntimeFile(layout, process.execPath, "node.exe");
});

after(async () => {
  delete process.env.GITHUB_TOKEN;
  delete process.env.SONAR_TOKEN;
  if (!enabled) return;
  bridge?.stop();
  await gateway?.stop();
  await new Promise((resolve) => setTimeout(resolve, 800));
  try {
    removeWorkerLayout(helper, layout);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
  }
});

describe("real Tirion with the supervisor's gateway (scripted provider)", { skip: !enabled }, () => {
  it("builds a container launch specification that satisfies every container rule, and refuses unsafe variations", () => {
    const input = { layout, tirionExe: tirionCopy, settingsFile, caBundle: caFile, sessionAlias: "int-1", workOrder: "Reply ok.", deadlineSeconds: 120, maxModelRequests: 5 };
    const spec = buildContainerWorkerLaunch(input);
    assert.deepEqual(verifyContainerLaunchSpec(spec, layout), []);
    assert.ok(spec.args.includes("--in-process") && spec.args.includes("external"));
    assert.ok(!Object.keys(spec.env).some((key) => /TOKEN|SECRET|GITHUB|SONAR/i.test(key)));
    const mutations: ((s: typeof spec) => typeof spec)[] = [
      (s) => ({ ...s, args: s.args.filter((a) => a !== "--in-process") }),
      (s) => ({ ...s, args: s.args.map((a) => (a === "external" ? "required" : a)) }),
      (s) => ({ ...s, args: s.args.map((a) => (a === "gpt-6-luna" ? "claude-sonnet-5.5" : a)) }),
      (s) => ({ ...s, args: [...s.args, "--allow-network"] }),
      (s) => ({ ...s, args: [...s.args, "--hooks-config", "x"] }),
      (s) => ({ ...s, args: s.args.map((a) => (a === "fail-on-ask" ? "auto-approve-ask" : a)) }),
      (s) => ({ ...s, env: { ...s.env, GITHUB_TOKEN: "x" } }),
      (s) => ({ ...s, env: { ...s.env, TIRION_HOME: `${LOCAL}\\Tirion` } }),
      (s) => ({ ...s, env: { ...s.env, TIRION_DISABLE_TELEMETRY: "0" } })
    ];
    for (const mutate of mutations) assert.ok(verifyContainerLaunchSpec(mutate(spec), layout).length > 0);
    assert.throws(() => buildContainerWorkerLaunch({ ...input, workOrder: "x".repeat(20_000) }));
    assert.throws(() => buildContainerWorkerLaunch({ ...input, sessionAlias: "sess_abc" }));
    assert.throws(() => buildContainerWorkerLaunch({ ...input, maxModelRequests: 0 }));
  });

  it("works end to end with placeholder credentials only: sign-in, a pinned-model prompt, and independent request evidence (no container)", { timeout: 300_000 }, async () => {
    const tirionHome = join(layout.homeDir, "tirion-unconfined");
    const login = await signInWorkerHome({ helper, layout, tirionExe: tirionCopy, settingsFile, caBundle: caFile, domain: DOMAIN, gatewayPort: gateway.port, tirionHome, grantContainer: false });
    assert.match(login.output, /signed in to GitHub Copilot/);
    const credential = JSON.parse(readFileSync(join(tirionHome, "auth", "accounts", "github_copilot", `${placeholderCredentialId}.json`), "utf8")) as { github_token: string; copilot_token: string };
    assert.match(credential.github_token, /^gho_[0-9a-f]{36}$/, "the worker's home holds only the gateway's placeholder");
    assert.match(credential.copilot_token, /^rlgw_/);

    const spec = buildContainerWorkerLaunch({ layout, tirionExe: tirionCopy, settingsFile, caBundle: caFile, sessionAlias: "int-run-1", workOrder: "Reply with the single word ok.", deadlineSeconds: 120, maxModelRequests: 5 });
    // The same arguments, except that no container confines it here: its shell sandbox is Tirion's own, as in the Phase 1 design.
    const args = spec.args.map((arg) => (arg === "external" ? "required" : arg));
    const proxy = `http://127.0.0.1:${gateway.port}`;
    const env = { ...buildContainerEnv(layout, containerTirionEnv(layout, { settingsFile, caBundle: caFile, tirionHome })), HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: "", no_proxy: "" };
    const child = spawn(spec.exe, args, { env, cwd: layout.scratchDir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill(), 150_000);
    const code: number | null = await new Promise((resolve) => child.on("close", resolve));
    clearTimeout(timer);
    assert.equal(code, 0, `${stdout.slice(-1200)}\n${stderr.slice(-1200)}`);

    const result = assessResultFile(spec.resultFile);
    assert.equal(result.state, "ok", JSON.stringify(result).slice(0, 600));
    const raw = JSON.parse(readFileSync(spec.resultFile, "utf8")) as { final_text?: string; provider?: string; configured_model?: string; effective_model?: unknown; sandbox_degraded?: boolean; usage?: { session?: { provider_requests?: unknown[] } } };
    assert.equal(raw.final_text, "ok from the scripted provider");
    assert.equal(raw.provider, "github_copilot");
    assert.equal(raw.configured_model, "gpt-6-luna");
    assert.equal(raw.effective_model, "gpt-6-luna", "a completed run reports its effective model");

    await gateway.stop();
    const evidence = assessGatewayJournal(journalPath);
    assert.equal(evidence.state, "ok");
    const attempts = raw.usage?.session?.provider_requests?.length ?? null;
    const findings = gatewayFindings(evidence, { worker: { attempts, servedModels: ["gpt-6-luna"] } });
    console.log(`observed: provider_requests=${String(attempts)} gateway=${JSON.stringify(evidence.state === "ok" ? { inference: evidence.inference, refused: evidence.deniedTargets, modelsExchanges: evidence.modelsExchanges } : evidence)}`);
    assert.deepEqual(findings.problems, [], findings.problems.join("; "));
    assert.equal(findings.corroborated, true);

    const bodies = provider.requests.map((request) => request.body).join("\n");
    assert.ok(!/canary-github|canary-sonar/.test(bodies), "no supervisor credential reached the provider through the worker");
    assert.ok(!/canary-github|canary-sonar/.test(`${stdout}${stderr}${login.output}`), "no supervisor credential reached the worker's output");
    assert.ok(provider.requests.every((request) => (JSON.parse(request.body) as { model: string }).model === "gpt-6-luna"));
    assert.equal(stamp(), realAccountStamp, "the user's real Tirion credential files were not touched");
  });

  it("KNOWN LIMITATION: the installed Tirion cannot run inside the AppContainer, because its private state is unreadable to a package SID", { timeout: 300_000 }, async () => {
    // A fresh home signed in against the gateway, keeping only the credential tree and letting the container create everything else.
    const tirionHome = join(layout.homeDir, "tirion");
    const second = await CopilotGateway.start({ repairId: `${layout.repairId}-b`, domain: DOMAIN, ca, upstream: provider, journalPath: join(layout.supervisorDir, "gateway-b.journal.json"), limits: { sessionLifetimeMs: 55 * 60_000 } });
    const pipeB = `redline-pipe-${randomBytes(16).toString("hex")}`;
    const bridgeB = await startPipeBridge(helper, { pipeName: pipeB, containerSid: layout.containerSid, tcpPort: second.port });
    try {
      const login = await signInWorkerHome({ helper, layout, tirionExe: tirionCopy, settingsFile, caBundle: caFile, domain: DOMAIN, gatewayPort: second.port, tirionHome });
      assert.ok(login.credentialFiles.length >= 1);
      for (const name of ["state", "workspaces", "cache", "runtime", "crash-inbox"]) rmSync(join(tirionHome, name), { recursive: true, force: true });
      aclGrant(helper, tirionHome, layout.containerSid, "modify");
      const requestsBefore = provider.requests.length;
      const spec = buildContainerWorkerLaunch({ layout, tirionExe: tirionCopy, settingsFile, caBundle: caFile, sessionAlias: "int-run-2", workOrder: "Reply with the single word ok.", deadlineSeconds: 60, maxModelRequests: 3 });
      const run = await runWorkerInContainer({ helper, layout, attempt: "contained", exe: spec.exe, args: spec.args, timeoutMs: 120_000, relayPipe: pipeB, env: spec.env });
      const output = `${readFileSync(run.stdoutFile, "utf8")}\n${readFileSync(run.stderrFile, "utf8")}`;
      assert.notEqual(run.exitCode, 0, "if this starts passing, Tirion's storage hardening changed and the AppContainer design should be re-evaluated");
      assert.match(output, /Access is denied/);
      assert.equal(provider.requests.length, requestsBefore, "the contained run never reached a model request");
      console.log(`container symptom: ${output.split(/\r?\n/).filter((line) => /denied/i.test(line)).slice(0, 2).join(" | ").slice(0, 300)}`);
    } finally {
      bridgeB.stop();
      await second.stop();
    }
  });
});
