import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { buildWorkerEnv, buildWorkerLaunch, LaunchError, resultRejections, verifyLaunchSpec, WORKER_ENV_ALLOWLIST, type LaunchInput } from "../src/repair/launch.ts";
import { assessCompletion, assessJsonl, assessResultFile, type ResultAssessment } from "../src/repair/run-evidence.ts";
import { parseSessionShow, TirionCliSessionLookup } from "../src/repair/session-lookup.ts";
import { buildHooksConfig, buildTirionSettings, extractProviderSettings, parseSettingsSubset, SettingsError, verifyHooksConfig, verifyTirionSettings, type ProviderSettings } from "../src/repair/settings.ts";

const scratch = mkdtempSync(join(tmpdir(), "redline-settings-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// The shape of the user's own settings as observed in Phase 0 (a reference to a credential, no secret).
const USER_SETTINGS = `schema_version = 1

[update]
channel = "release"

[provider_profiles]

[provider_profiles.github_copilot]
service = "github_copilot"

[provider_profiles.github_copilot.authentication.primary]
id = "TIRION_CREDENTIAL_9C21A6D375E30A64836E86A120D54DB6"
scope = "user"
source = "oauth"

[roles]
build = "claude-sonnet-5-5"

[model_profiles]

[model_profiles.claude-sonnet-5-5]
provider_profile = "github_copilot"
base_model = "claude-sonnet-5.5"

[permissions]
access = "auto"

[tui]
theme = "default"
`;

const provider = (): ProviderSettings => extractProviderSettings(USER_SETTINGS);
const generated = (editable: string[] = ["src/shipments/eta.ts"]): string => buildTirionSettings({ provider: provider(), editable });

describe("Redline-owned Tirion settings", () => {
  it("takes only a credential reference from the user's settings, never their permissions", () => {
    assert.deepEqual(provider(), {
      profileName: "github_copilot", service: "github_copilot", credentialId: "TIRION_CREDENTIAL_9C21A6D375E30A64836E86A120D54DB6",
      credentialScope: "user", credentialSource: "oauth", modelProfile: "claude-sonnet-5-5", baseModel: "claude-sonnet-5.5"
    });
    const text = generated();
    assert.doesNotMatch(text, /access = "auto"/);
    assert.match(text, /access = "manual"/);
  });

  it("satisfies every requirement it is verified against", () => {
    assert.deepEqual(verifyTirionSettings(generated(), { editable: ["src/shipments/eta.ts"] }), []);
  });

  it("pins the worker to GPT-6 Luna on Copilot instead of inheriting the user's model", () => {
    const text = generated();
    assert.match(text, /build = "redline-gpt-6-luna"/);
    assert.match(text, /base_model = "gpt-6-luna"/);
    assert.doesNotMatch(text, /claude-sonnet/);
    assert.ok(verifyTirionSettings(text.replace('base_model = "gpt-6-luna"', 'base_model = "claude-sonnet-5.5"'), { editable: ["src/shipments/eta.ts"] }).length > 0);
    assert.throws(() => buildTirionSettings({ provider: { ...provider(), service: "openai" }, editable: ["src/a.ts"] }), /requires the github_copilot/);
  });

  it("enables hooks, sets manual permissions, disables memory, subagents and telemetry, and scopes the rules", () => {
    const doc = parseSettingsSubset(generated());
    const get = (path: string): unknown => path.split(".").reduce<unknown>((node, key) => (node as Record<string, unknown>)?.[key], doc);
    assert.equal(get("hooks.enabled"), true);
    assert.equal(get("permissions.access"), "manual");
    assert.equal(get("memory.auto_save"), false);
    assert.equal(get("memory.enabled"), false);
    assert.equal(get("subagents.enabled"), false);
    assert.equal(get("telemetry.enabled"), false);
    assert.equal(get("context.agents_md_budget_bytes"), 0);
    const allow = get("permissions.allow") as string[];
    assert.ok(allow.includes("Edit(src/shipments/eta.ts)") && allow.includes("Bash(node --test)"));
    assert.ok(allow.every((rule) => !rule.includes("*")), "no wildcard is ever allowed");
    const deny = get("permissions.deny") as string[];
    assert.ok(deny.includes("Edit(tests/**)") && deny.includes("Edit(package.json)") && deny.includes("Read(.env)"));
  });

  it("is rejected when hooks are disabled through settings", () => {
    const disabled = generated().replace("[hooks]\nenabled = true", "[hooks]\nenabled = false");
    assert.ok(verifyTirionSettings(disabled, { editable: ["src/shipments/eta.ts"] }).some((p) => /hooks\.enabled must be true/.test(p)));
  });

  it("is rejected when it inherits permissive behaviour, or loosens a rule", () => {
    const editable = ["src/shipments/eta.ts"];
    assert.ok(verifyTirionSettings(generated().replace('access = "manual"', 'access = "auto"'), { editable }).some((p) => /access must be "manual"/.test(p)));
    assert.ok(verifyTirionSettings(generated().replace("full_access_available = false", "full_access_available = true"), { editable }).length > 0);
    assert.ok(verifyTirionSettings(generated().replace('  "Edit(src/shipments/eta.ts)",', '  "Edit(src/shipments/eta.ts)",\n  "Edit(**)",'), { editable }).some((p) => /unexpected allow rule Edit\(\*\*\)/.test(p)));
    assert.ok(verifyTirionSettings(generated().replace('  "Edit(tests/**)",\n', ""), { editable }).some((p) => /missing deny rule Edit\(tests\/\*\*\)/.test(p)));
    assert.ok(verifyTirionSettings(generated().replace("[memory]\nenabled = false\nauto_save = false", "[memory]\nenabled = true\nauto_save = true"), { editable }).length > 0);
    assert.ok(verifyTirionSettings(generated().replace("[telemetry]\nenabled = false", "[telemetry]\nenabled = true"), { editable }).length > 0);
    assert.ok(verifyTirionSettings(generated().replace("[subagents]\nenabled = false", "[subagents]\nenabled = true"), { editable }).length > 0);
  });

  it("is rejected when it configures MCP, plugins, credentials or a token-looking value", () => {
    const editable = ["src/shipments/eta.ts"];
    assert.ok(verifyTirionSettings(`${generated()}\n[mcp]\nx = "y"\n`, { editable }).some((p) => /\[mcp\]/.test(p)));
    assert.ok(verifyTirionSettings(`${generated()}\n[github]\ntoken = "abc"\n`, { editable }).some((p) => /credential field/.test(p)));
    assert.ok(verifyTirionSettings(`${generated()}\n[web]\nurl = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"\n`, { editable }).some((p) => /looks like a token/.test(p)));
  });

  it("rejects a settings file it cannot fully understand instead of partly checking it", () => {
    const problems = verifyTirionSettings(`${generated()}\n[x]\ninline = { a = 1 }\n`, { editable: ["src/shipments/eta.ts"] });
    assert.ok(problems.some((p) => /unsupported value/.test(p)), problems.join("; "));
    assert.throws(() => parseSettingsSubset("[a]\nk = 1\nk = 2\n"), SettingsError);
    assert.throws(() => parseSettingsSubset("a.b = 1\n"), SettingsError);
    assert.deepEqual(parseSettingsSubset('name   =   "value"\nflag = true'), { name: "value", flag: true });
    assert.throws(() => parseSettingsSubset(`name = ${" ".repeat(20_000)}"a\u2028b"`), SettingsError);
  });

  it("refuses a provider credential that looks like a GitHub or Sonar credential", () => {
    assert.throws(() => buildTirionSettings({ provider: { ...provider(), credentialId: "GITHUB_TOKEN_1" }, editable: ["src/a.ts"] }), SettingsError);
    assert.throws(() => buildTirionSettings({ provider: { ...provider(), credentialId: "SONAR_PROJECT" }, editable: ["src/a.ts"] }), SettingsError);
    assert.throws(() => buildTirionSettings({ provider: { ...provider(), profileName: "x\ny" }, editable: ["src/a.ts"] }), SettingsError);
    assert.throws(() => buildTirionSettings({ provider: provider(), editable: ["tests/a.ts"].map((p) => p.replace("tests/", "../")) }), /../);
  });
});

describe("guard hooks config", () => {
  const input = () => ({ nodePath: process.execPath, guardScript: join(scratch, "guard-hook.ts"), root: join(scratch, "wt"), editable: ["src/eta.js"], auditPath: join(scratch, "audit.jsonl"), nonce: "0123456789abcdef0123456789abcdef" });

  it("configures SessionStart, PreToolUse and PostToolUse, every hook failing closed", () => {
    const config = buildHooksConfig(input());
    assert.deepEqual(verifyHooksConfig(config), []);
    for (const event of ["SessionStart", "PreToolUse", "PostToolUse"]) {
      const hook = config.hooks[event]?.[0]?.hooks[0];
      assert.equal(hook?.onFailure, "block");
      assert.deepEqual(hook?.args.slice(1, 4), ["--root", join(scratch, "wt"), "--allow"]);
    }
  });

  it("is rejected when a hook would fail open or an event is missing", () => {
    const config = buildHooksConfig(input());
    const loose = JSON.parse(JSON.stringify(config));
    delete loose.hooks.PreToolUse[0].hooks[0].onFailure;
    assert.ok(verifyHooksConfig(loose).some((p) => /PreToolUse hook .* must have onFailure "block"/.test(p)));
    const missing = JSON.parse(JSON.stringify(config));
    delete missing.hooks.SessionStart;
    assert.ok(verifyHooksConfig(missing).some((p) => /SessionStart has no hook/.test(p)));
  });

  it("refuses an audit file or guard script inside the worktree, and a bad nonce", () => {
    assert.throws(() => buildHooksConfig({ ...input(), auditPath: join(scratch, "wt", "audit.jsonl") }), /outside the worktree/);
    assert.throws(() => buildHooksConfig({ ...input(), guardScript: join(scratch, "wt", "guard.ts") }), /outside the worktree/);
    assert.throws(() => buildHooksConfig({ ...input(), nonce: "zz" }), SettingsError);
  });
});

const canaries = { GITHUB_TOKEN: "ghp_canary_github_0001", GH_TOKEN: "gh_canary_0002", SONAR_TOKEN: "sqp_canary_sonar_0003", OPENAI_API_KEY: "sk-canary-0004", ANTHROPIC_API_KEY: "ak-canary-0005", GITHUB_REPOSITORY: "canary-owner/canary-repo", SONAR_HOST_URL: "https://sonar.canary.example", SONAR_PROJECT_KEY: "canary_project_key", REDLINE_INVESTIGATOR_MODEL: "ollama:canary" };
const parentEnv = (): NodeJS.ProcessEnv => ({ ...Object.fromEntries(WORKER_ENV_ALLOWLIST.map((name) => [name, join(scratch, "env", name)])), ...canaries });

const launchInput = (overrides: Partial<LaunchInput> = {}): LaunchInput => ({
  tirionPath: process.execPath,
  worktree: join(scratch, "wt"),
  sessionAlias: "rr-test-abc12345",
  storageDir: join(scratch, "art", "sessions"),
  resultFile: join(scratch, "art", "result.json"),
  jsonlFile: join(scratch, "art", "run.jsonl"),
  stderrFile: join(scratch, "art", "stderr.txt"),
  settingsFile: join(scratch, "art", "settings.toml"),
  hooksFile: join(scratch, "art", "hooks.json"),
  deadlineSeconds: 900,
  maxModelRequests: 60,
  workOrder: "Fix the failing test by editing only src/eta.js.",
  parentEnv: parentEnv(),
  ...overrides
});

describe("worker launch specification (built, never started)", () => {
  it("passes every mandatory flag and runs the worker non-detached", () => {
    const spec = buildWorkerLaunch(launchInput());
    const at = (flag: string): string | undefined => spec.args[spec.args.indexOf(flag) + 1];
    assert.equal(at("--shell-sandbox"), "required");
    assert.equal(at("--build-provider-profile"), "github_copilot");
    assert.equal(at("--build-base-model"), "gpt-6-luna");
    assert.equal(at("--prompt-permission-mode"), "fail-on-ask");
    assert.equal(at("--access"), "manual");
    assert.equal(at("--format"), "jsonl");
    assert.equal(at("--prompt"), "-");
    assert.equal(at("--session-id"), "rr-test-abc12345");
    assert.ok(spec.args.includes("--no-subagents") && spec.args.includes("--no-memory-auto-save"));
    assert.equal(at("--hooks-config"), `@${join(scratch, "art", "hooks.json")}`);
    assert.equal(spec.options.detached, false);
    assert.equal(spec.stdin, "Fix the failing test by editing only src/eta.js.");
    assert.deepEqual(verifyLaunchSpec(spec), []);
    assert.match(spec.digest, /^[0-9a-f]{64}$/);
  });

  it("never passes a resume, network, ephemeral or auto-approve flag", () => {
    const spec = buildWorkerLaunch(launchInput());
    for (const flag of ["--resume", "--resume-existing", "--continue", "--allow-network", "--ephemeral", "--mcp-config", "--in-process"]) assert.equal(spec.args.includes(flag), false, flag);
    assert.equal(spec.args.some((arg) => /auto-approve|allow-and-record/.test(arg)), false);
  });

  it("gives the worker only the allowlisted environment, and no GitHub, Sonar or model credential", () => {
    const spec = buildWorkerLaunch(launchInput());
    const allowed = new Set([...WORKER_ENV_ALLOWLIST.map((n) => n.toLowerCase()), "tirion_settings_path", "tirion_disable_telemetry", "tirion_context_agents_md_budget_bytes"]);
    for (const key of Object.keys(spec.env)) assert.ok(allowed.has(key.toLowerCase()), `unexpected variable ${key}`);
    const blob = JSON.stringify(spec);
    for (const [name, value] of Object.entries(canaries)) {
      assert.ok(!(name in spec.env), `${name} must not be inherited`);
      assert.equal(blob.includes(value), false, `${name}'s value must not appear anywhere in the launch`);
    }
    assert.equal(spec.env.TIRION_SETTINGS_PATH, join(scratch, "art", "settings.toml"));
    assert.equal(spec.env.TIRION_DISABLE_TELEMETRY, "1");
  });

  it("refuses to launch when an allowlisted variable is missing, because the sandbox would degrade", () => {
    const env = parentEnv();
    delete env[WORKER_ENV_ALLOWLIST[WORKER_ENV_ALLOWLIST.length - 1] as string];
    assert.throws(() => buildWorkerLaunch(launchInput({ parentEnv: env })), (e) => e instanceof LaunchError && /would degrade/.test(e.message));
  });

  it("refuses artifacts inside the worktree, relative paths, a reserved alias and unbounded limits", () => {
    assert.throws(() => buildWorkerLaunch(launchInput({ storageDir: join(scratch, "wt", "sessions") })), /outside the worktree/);
    assert.throws(() => buildWorkerLaunch(launchInput({ resultFile: "result.json" })), /absolute/);
    assert.throws(() => buildWorkerLaunch(launchInput({ sessionAlias: "sess_0123456789abcdef" })), /session alias/);
    assert.throws(() => buildWorkerLaunch(launchInput({ deadlineSeconds: 86_400 })), /deadlineSeconds/);
    assert.throws(() => buildWorkerLaunch(launchInput({ maxModelRequests: 0 })), /maxModelRequests/);
    assert.throws(() => buildWorkerLaunch(launchInput({ workOrder: "" })), /work order/);
  });

  it("is re-verified independently, so a tampered spec is caught before any spawn", () => {
    const good = buildWorkerLaunch(launchInput());
    const without = (flag: string, value = true): typeof good => {
      const args = [...good.args];
      const index = args.indexOf(flag);
      args.splice(index, value ? 2 : 1);
      return { ...good, args };
    };
    assert.ok(verifyLaunchSpec(without("--shell-sandbox")).some((p) => /--shell-sandbox required/.test(p)));
    assert.ok(verifyLaunchSpec(without("--hooks-config")).some((p) => /hooks config/.test(p)));
    assert.ok(verifyLaunchSpec(without("--no-subagents", false)).some((p) => /--no-subagents/.test(p)));
    assert.ok(verifyLaunchSpec({ ...good, args: [...good.args, "--resume-existing"] }).some((p) => /--resume-existing/.test(p)));
    assert.ok(verifyLaunchSpec({ ...good, args: [...good.args, "--build-base-model", "claude-sonnet-5.5"] }).some((p) => /--build-base-model/.test(p)));
    assert.ok(verifyLaunchSpec({ ...good, args: [...good.args, "--build-base-model=claude-sonnet-5.5"] }).some((p) => /--build-base-model/.test(p)));
    assert.ok(verifyLaunchSpec(without("--build-provider-profile")).some((p) => /--build-provider-profile/.test(p)));
    assert.ok(verifyLaunchSpec({ ...good, args: good.args.map((a) => (a === "fail-on-ask" ? "auto-approve-ask" : a)) }).some((p) => /fail-on-ask/.test(p)));
    assert.ok(verifyLaunchSpec({ ...good, options: { ...good.options, detached: true } as never }).some((p) => /not be detached/.test(p)));
    assert.ok(verifyLaunchSpec({ ...good, env: { ...good.env, GITHUB_TOKEN: "x" } }).some((p) => /GITHUB_TOKEN/.test(p)));
    assert.ok(verifyLaunchSpec({ ...good, env: { ...good.env, EXTRA: "x" } }).some((p) => /not on the allowlist/.test(p)));
  });

  it("builds an environment of exactly the allowlist plus the three variables Redline sets itself", () => {
    const env = buildWorkerEnv(parentEnv(), join(scratch, "s.toml"));
    assert.deepEqual(Object.keys(env).map((key) => key.toLowerCase()).sort(), [...WORKER_ENV_ALLOWLIST.map((n) => n.toLowerCase()), "tirion_context_agents_md_budget_bytes", "tirion_disable_telemetry", "tirion_settings_path"].sort());
    assert.equal(env.TIRION_CONTEXT_AGENTS_MD_BUDGET_BYTES, "0");
  });

  it("rejects results that report a degraded sandbox, auto-approval or a permissive mode", () => {
    const ok = { sessionId: "s", outcomeStatus: "completed", outcomeReason: null, exitCode: 0, exitClassification: "success", toolCalls: 1, sandboxDegraded: false, approvalBypass: false, permissionMode: "fail-on-ask", modelEvidenceProblems: [] };
    assert.deepEqual(resultRejections(ok), []);
    assert.match(resultRejections({ ...ok, sandboxDegraded: true })[0] ?? "", /sandbox_degraded is true/);
    assert.match(resultRejections({ ...ok, approvalBypass: true })[0] ?? "", /approval_bypass/);
    assert.match(resultRejections({ ...ok, permissionMode: "allow-and-record" })[0] ?? "", /not fail-on-ask/);
  });
});

describe("result file, JSONL and completion assessment", () => {
  const file = (name: string, content: string): string => {
    const path = join(scratch, name);
    writeFileSync(path, content);
    return path;
  };
  const good = {
    schema_version: 1, session_id: "sess_1", outcome: { status: "completed" }, exit_code: 0, exit_classification: "success",
    tools: { calls: 2 }, permissions: { mode: "fail-on-ask" }, sandbox_degraded: false, approval_bypass: false,
    provider: "github_copilot", configured_model: "gpt-6-luna", effective_model: "gpt-6-luna",
    usage: { session: { provider_requests: [{ requested_provider: "github_copilot", provider_profile: "github_copilot", requested_model: "gpt-6-luna", served_model: "gpt-6-luna" }] } }
  };
  const stream = (status: string | null, session = "sess_1"): string =>
    [JSON.stringify({ type: "stream_header", data: { session_id: session } }), ...(status === null ? [] : [JSON.stringify({ type: "run_outcome", data: { outcome: { status } } })])].join("\n");

  it("reads a result file and never defaults a flag it cannot read", () => {
    assert.equal(assessResultFile(null).state, "missing");
    assert.equal(assessResultFile(join(scratch, "nope.json")).state, "missing");
    assert.equal(assessResultFile(file("r-bad.json", "{")).state, "unreadable");
    assert.equal(assessResultFile(file("r-arr.json", "[]")).state, "invalid");
    const noFlag: Record<string, unknown> = { ...good };
    delete noFlag.sandbox_degraded;
    assert.equal(assessResultFile(file("r-noflag.json", JSON.stringify(noFlag))).state, "invalid");
    assert.equal(assessResultFile(file("r-v2.json", JSON.stringify({ ...good, schema_version: 2 }))).state, "invalid");
    const ok = assessResultFile(file("r-ok.json", JSON.stringify(good)));
    assert.ok(ok.state === "ok" && ok.result.toolCalls === 2 && ok.result.sandboxDegraded === false);
  });

  it("reads a JSONL stream, noting a torn tail and a missing run_outcome", () => {
    const done = assessJsonl(file("j-ok.jsonl", `${stream("completed")}\n`));
    assert.ok(done.state === "ok" && done.runOutcome?.status === "completed" && done.sessionId === "sess_1");
    const torn = assessJsonl(file("j-torn.jsonl", `${stream(null)}\n{"type":"text_del`));
    assert.ok(torn.state === "ok" && torn.runOutcome === null && torn.tornTail && torn.unparseableLines === 1);
    assert.equal(assessJsonl(null).state, "missing");
  });

  it("rejects missing or inconsistent served-model evidence, including a fallback request", () => {
    for (const [name, content] of [
      ["good", good],
      ["missing", { ...good, usage: {} }],
      ["empty-requests", { ...good, usage: { session: { provider_requests: [] } } }],
      ["malformed-request", { ...good, usage: { session: { provider_requests: [null] } } }],
      ["missing-effective", (({ effective_model: _effective, ...rest }) => rest)(good)],
      ["null-effective", { ...good, effective_model: null }],
      ["malformed-effective", { ...good, effective_model: 123 }],
      ["wrong-config", { ...good, configured_model: "claude-sonnet-5.5" }],
      ["wrong-effective", { ...good, effective_model: "claude-sonnet-5.5" }],
      ["fallback", { ...good, usage: { session: { provider_requests: [
        ...good.usage.session.provider_requests,
        { requested_provider: "github_copilot", provider_profile: "github_copilot", requested_model: "gpt-6-luna", served_model: "claude-sonnet-5.5" }
      ] } } }]
    ] as const) {
      const assessed = assessResultFile(file(`model-${name}.json`, JSON.stringify(content)));
      assert.equal(assessed.state, "ok");
      if (assessed.state === "ok") assert.equal(resultRejections(assessed.result).length === 0, name === "good", name);
    }
  });

  it("calls a run complete only when the event, the result and the exit status all agree", () => {
    const result = assessResultFile(file("c-result.json", JSON.stringify(good))) as ResultAssessment;
    const jsonl = assessJsonl(file("c-ok.jsonl", `${stream("completed")}\n`));
    const complete = assessCompletion({ exitStatus: 0, result, jsonl });
    assert.deepEqual([complete.complete, complete.successful, complete.problems], [true, true, []]);
    assert.equal(assessCompletion({ exitStatus: 1, result, jsonl }).complete, false);
    assert.equal(assessCompletion({ exitStatus: null, result, jsonl }).complete, false);
    assert.equal(assessCompletion({ exitStatus: 0, result, jsonl: assessJsonl(file("c-none.jsonl", stream(null))) }).complete, false);
    assert.equal(assessCompletion({ exitStatus: 0, result: { state: "missing" }, jsonl }).complete, false);
    assert.equal(assessCompletion({ exitStatus: 0, result, jsonl: assessJsonl(file("c-other.jsonl", `${stream("completed", "sess_2")}\n`)) }).complete, false);
    assert.equal(assessCompletion({ exitStatus: 0, result, jsonl, expectedSessionId: "sess_9" }).complete, false);
  });

  it("rejects interrupted, duplicate, malformed and contradictory completion streams", () => {
    const result = assessResultFile(file("integrity-result.json", JSON.stringify(good)));
    const outcome = JSON.stringify({ type: "run_outcome", data: { outcome: { status: "completed" } } });
    const conflicting = JSON.stringify({ type: "run_outcome", data: { outcome: { status: "failed" } } });
    const header = JSON.stringify({ type: "stream_header", data: { session_id: "sess_1" } });
    for (const [name, text] of [
      ["torn-after", `${header}\n${outcome}\n{"type":`],
      ["valid-after", `${header}\n${outcome}\n${JSON.stringify({ type: "started" })}\n`],
      ["no-newline", `${header}\n${outcome}`],
      ["duplicate", `${header}\n${outcome}\n${outcome}\n`],
      ["conflicting", `${header}\n${outcome}\n${conflicting}\n`],
      ["terminal-conflict", `${header}\n${JSON.stringify({ type: "failed" })}\n${outcome}\n`],
      ["duplicate-headers", `${header}\n${header}\n${outcome}\n`],
      ["malformed-event", `${header}\n[]\n${outcome}\n`],
      ["malformed-outcome", `${header}\n${JSON.stringify({ type: "run_outcome", data: { outcome: { status: 1 } } })}\n`],
      ["interrupted-before-outcome", `${header}\n${JSON.stringify({ type: "started" })}\n`]
    ]) {
      const jsonl = assessJsonl(file(`integrity-${name}.jsonl`, text));
      assert.equal(assessCompletion({ exitStatus: 0, result, jsonl }).complete, false, name);
    }
    const mismatchedReason = `${header}\n${JSON.stringify({ type: "run_outcome", data: { outcome: { status: "completed", reason: "unexpected" } } })}\n`;
    assert.equal(assessCompletion({ exitStatus: 0, result, jsonl: assessJsonl(file("integrity-reason.jsonl", mismatchedReason)) }).complete, false);
  });
});

describe("session metadata parsing (the `sessions show --json` envelope observed in Phase 0)", () => {
  const now = new Date("2026-12-22T10:00:00Z");
  const found = { schema: 1, command: "sessions.show", data: { metadata: { id: "sess_abc", alias: "rr-1", status: "running", last_turn_outcome: null, resume_available: true, ended_at: "", cwd: "C:\\wt", last_activity_at: "2026-12-22T09:59:00Z" } } };

  it("parses a found session without treating `running` as proof of anything", () => {
    const observed = parseSessionShow("rr-1", { status: 0, stdout: JSON.stringify(found), stderr: "" }, now);
    assert.deepEqual([observed.lookup, observed.sessionId, observed.status, observed.alias, observed.cwd, observed.endedAt], ["found", "sess_abc", "running", "rr-1", "C:\\wt", null]);
  });
  it("parses not_found from the error envelope on stderr", () => {
    const envelope = { schema: 1, command: "sessions.show", error: { kind: "not_found", message: 'no sessions named "rr-1"' } };
    assert.equal(parseSessionShow("rr-1", { status: 3, stdout: "", stderr: JSON.stringify(envelope) }, now).lookup, "not_found");
  });
  it("reports anything else as an error, never as found or missing", () => {
    assert.equal(parseSessionShow("rr-1", { status: 1, stdout: "garbage", stderr: "" }, now).lookup, "error");
    assert.equal(parseSessionShow("rr-1", { status: 0, stdout: JSON.stringify({ data: {} }), stderr: "" }, now).lookup, "error");
    assert.equal(parseSessionShow("rr-1", { status: null, stdout: "", stderr: "", error: "ENOENT" }, now).lookup, "error");
    assert.equal(parseSessionShow("rr-1", { status: 1, stdout: JSON.stringify({ error: { kind: "state", message: "store busy" } }), stderr: "" }, now).lookup, "error");
  });
  it("queries only metadata, with the isolated store flag before the subcommand", async () => {
    let seen: readonly string[] = [];
    const lookup = new TirionCliSessionLookup({ tirionPath: "tirion.exe", storageDir: "S:\\store", now: () => now, exec: (_command, args) => ((seen = args), { status: 0, stdout: JSON.stringify(found), stderr: "" }) });
    const observed = await lookup.show("rr-1");
    assert.deepEqual(seen, ["--session-storage-dir", "S:\\store", "sessions", "show", "rr-1", "--json"]);
    assert.equal(observed.lookup, "found");
    assert.ok(!seen.includes("--resume") && !seen.includes("--prompt"));
  });
});
