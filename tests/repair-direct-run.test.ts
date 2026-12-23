import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { FailedCiRun } from "../src/engine/types.ts";
import { PathBoundaryError } from "../src/engine/safe-path.ts";
import { planRepair, verifyPlan } from "../src/engine/stages.ts";
import { notConfigured } from "../src/sonar/intel.ts";
import { fingerprintRepository, functionsFromDiff, isToolArtifact, runDirectRepair, type CheckSpec, type DirectRepairOptions, type RepairProposal } from "../src/repair/direct-run.ts";
import { runRepairCommand } from "../src/repair/cli.ts";
import { authorizeVerifiedRepairHandoff, createVerifiedRepairHandoff, persistVerifiedRepairHandoff, readVerifiedRepairHandoff, repairHandoffPath } from "../src/repair/handoff.ts";
import { latestProposalPath, readDecision, recordDecision, ReviewError, startReviewServer, writeProposalArtifacts } from "../src/repair/review.ts";
import { renderProposalHtml } from "../src/repair/proposal-report.ts";
import { investigationOf, sampleFailure } from "./investigator-helpers.ts";

const scratch = mkdtempSync(join(tmpdir(), "redline-direct-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" } });

const FILE = "src/cart/total.ts";
const BUGGY = "export const total = (a: number, b: number): number => a - b; // BUG\n";
const FIXED = "export const total = (a: number, b: number): number => a + b;\n";
const TEST_ONLY: CheckSpec[] = [{ name: "test", command: "npm test", args: ["test"] }];
const USER_SETTINGS = `schema_version = 1

[provider_profiles]

[provider_profiles.github_copilot]
service = "github_copilot"

[provider_profiles.github_copilot.authentication.primary]
id = "TIRION_CREDENTIAL_0123456789ABCDEF"
scope = "user"
source = "oauth"

[roles]
build = "somebody-elses-model"

[model_profiles]

[model_profiles.somebody-elses-model]
provider_profile = "github_copilot"
base_model = "not-the-pinned-model"
`;

type Fixture = { repo: string; runDir: string; runId: string; settings: string; failure: FailedCiRun };

/** A real local git repository whose `npm test` fails until src/cart/total.ts is fixed, plus a verified, authorized handoff for it. */
function fixture(name: string, source: string = BUGGY): Fixture {
  const base = join(scratch, name);
  const repo = join(base, "target");
  mkdirSync(join(repo, "src", "cart"), { recursive: true });
  mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "target", private: true, scripts: { test: "node tests/check.mjs" } }));
  writeFileSync(join(repo, FILE), source);
  writeFileSync(join(repo, "README.md"), "target\n");
  writeFileSync(join(repo, "tests", "check.mjs"), `import { readFileSync } from "node:fs";\nconst text = readFileSync(new URL("../${FILE}", import.meta.url), "utf8");\nif (text.includes("BUG")) { console.error("FAIL total is wrong"); process.exit(1); }\nconsole.log("ok");\n`);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "https://github.com/tashad19/dispatch-api.git");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  const sha = git(repo, "rev-parse", "HEAD").trim();
  const failure: FailedCiRun = {
    ...sampleFailure,
    source: { kind: "github-api", apiUrl: "https://api.github.com", fetchedAt: "2026-12-21T17:17:57.340Z" },
    repository: "tashad19/dispatch-api",
    commit: { sha, branch: "fix/total" },
    pullRequest: { number: 4, title: "fix total", headSha: sha, author: "t", url: "https://github.com/tashad19/dispatch-api/pull/4" }
  };
  const investigation = investigationOf();
  const sonar = notConfigured(failure);
  const plan = planRepair(failure, investigation, sonar);
  assert.deepEqual(plan.expectedFiles, [FILE]);
  const verification = verifyPlan(failure, investigation, plan, sonar);
  const runId = "direct-run";
  const runDir = join(base, "runs", runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "checkpoint.json"),
    JSON.stringify({
      runId,
      workflowRunId: "omega-run",
      checkpoint: {
        id: "c",
        phase: "finished",
        completedNodeIds: ["load_failure", "investigate_failure", "localize_failure", "gather_sonar_intelligence", "plan_repair", "verify_plan", "write_morning_report"],
        nextNodeIds: [],
        state: { input: {}, nodes: { load_failure: { content: failure }, investigate_failure: { content: investigation }, gather_sonar_intelligence: { content: sonar }, localize_failure: { content: null }, plan_repair: { content: plan }, verify_plan: { content: verification } } }
      }
    })
  );
  const handoff = createVerifiedRepairHandoff({ runId, failure, investigation, sonar, plan, verification });
  assert.ok(handoff);
  const path = repairHandoffPath(runDir);
  persistVerifiedRepairHandoff(path, handoff);
  authorizeVerifiedRepairHandoff(path, handoff.planDigest);
  const settings = join(base, "user-settings.toml");
  writeFileSync(settings, USER_SETTINGS);
  return { repo, runDir, runId, settings, failure };
}

const options = (f: Fixture, extra: Partial<DirectRepairOptions> = {}): DirectRepairOptions => ({
  runDir: f.runDir,
  runId: f.runId,
  repoPath: f.repo,
  tirionPath: process.execPath,
  userSettingsPath: f.settings,
  parentEnv: { ...process.env, GITHUB_TOKEN: "ghp_secret_should_not_leak", SONAR_TOKEN: "sqp_secret", OPENAI_API_KEY: "sk-secret" },
  checks: TEST_ONLY,
  ...extra
});

const worker = (edit: (cwd: string) => void, seen?: { env?: Record<string, string>; args?: string[]; stdin?: string }): NonNullable<DirectRepairOptions["runWorker"]> =>
  async (spec) => {
    if (seen) Object.assign(seen, { env: spec.env, args: spec.args, stdin: spec.stdin });
    edit(spec.options.cwd);
    return { exitCode: 0, signal: null, timedOut: false, error: null, durationMs: 5, startedAt: new Date().toISOString() };
  };

describe("direct repair run", () => {
  it("reproduces the failure, captures the worker's real diff, tests the modified copy and leaves the source repository alone", async () => {
    const f = fixture("e2e");
    const before = fingerprintRepository(f.repo);
    const seen: { env?: Record<string, string>; args?: string[]; stdin?: string } = {};
    const result = await runDirectRepair(options(f, { runWorker: worker((cwd) => writeFileSync(join(cwd, FILE), FIXED), seen) }));
    const p = result.proposal;

    assert.equal(p.tests.reproduced, true, JSON.stringify([p.repair.reasons, p.repair.steps]));
    assert.equal(p.tests.before[0]?.status, "failed");
    assert.match(p.tests.before[0]?.outputTail ?? "", /FAIL total is wrong/);
    assert.equal(p.repair.status, "changes_captured");
    assert.deepEqual(p.repair.changedFiles.map((file) => file.path), [FILE]);
    assert.match(p.repair.diff, /-export const total .*BUG/);
    assert.match(p.repair.diff, /\+export const total .*a \+ b;/);
    assert.equal(p.tests.after[0]?.status, "passed");
    assert.equal(p.tests.after[0]?.exitCode, 0);
    assert.equal(p.repair.validation?.status, "passed");
    assert.equal(p.repair.authoritativeRepository?.unchanged, true);
    assert.deepEqual(fingerprintRepository(f.repo), before);
    assert.equal(git(f.repo, "status", "--porcelain").trim(), "");
    assert.equal(readFileSync(join(f.repo, FILE), "utf8"), BUGGY);

    // A fake worker leaves no Tirion result file or guard audit, so the proposal must not claim a verified repair.
    assert.ok(p.repair.worker.evidenceProblems.length > 0);
    assert.equal(p.readiness, "needs_attention");
    assert.equal(p.risk.classification, "high");
    assert.equal(p.approval.state, "pending");

    // Provider and model are pinned and the environment is scrubbed, whatever the user's own settings and shell hold.
    assert.equal(seen.args?.[seen.args.indexOf("--build-provider-profile") + 1], "github_copilot");
    assert.equal(seen.args?.[seen.args.indexOf("--build-base-model") + 1], "gpt-6-luna");
    assert.ok(seen.args?.includes("--shell-sandbox") && seen.args.includes("fail-on-ask"));
    assert.deepEqual(Object.keys(seen.env ?? {}).filter((key) => /token|secret|key|github|sonar|openai/i.test(key)), []);
    assert.match(seen.stdin ?? "", /edit ONLY these files: src\/cart\/total\.ts/);
    const settings = readFileSync(join(result.attemptDir, "worker", "tirion-settings.toml"), "utf8");
    assert.match(settings, /base_model = "gpt-6-luna"/);
    assert.doesNotMatch(settings, /not-the-pinned-model|somebody-elses-model/);
    assert.ok(!existsSync(join(result.attemptDir, "worktree", ".git", "refs", "remotes")) || !readFileSync(join(result.attemptDir, "worktree", ".git", "config"), "utf8").includes("[remote"));

    assert.ok(existsSync(result.proposalPath));
    assert.equal(latestProposalPath(f.runDir), result.proposalPath);
    assert.ok(existsSync(join(result.attemptDir, "proposal.patch")));
    const files = writeProposalArtifacts(result.proposalPath);
    const html = readFileSync(files.html, "utf8");
    assert.match(html, /Human decision/);
    assert.match(html, /controls are inactive/);
    assert.match(readFileSync(files.markdown, "utf8"), /## Tests/);
  });

  it("reports repair startup without echoing the run identifier", async (t) => {
    const f = fixture("cli-fixed", FIXED);
    const consoleLog = t.mock.method(console, "log", () => {});
    await runRepairCommand({
      "run-repair": true,
      "run-id": f.runId,
      "repo-path": f.repo,
      "tirion-path": process.execPath,
      "tirion-user-settings": f.settings
    }, f.runDir, scratch, { ok: 0, workflowFailed: 3 });
    const startup = consoleLog.mock.calls.map((call) => String(call.arguments[0])).find((line) => line.startsWith("[repair] starting repair"));
    assert.ok(startup);
    assert.ok(!startup.includes(f.runId));
    assert.ok(!startup.includes(readVerifiedRepairHandoff(repairHandoffPath(f.runDir)).planDigest.slice(0, 12)));
    assert.match(startup, /verified plan/);
  });

  it("rejects a repair attempts directory redirected outside the run", async () => {
    const f = fixture("attempts-link");
    const outside = join(scratch, "outside-attempts");
    mkdirSync(outside);
    symlinkSync(outside, join(f.runDir, "repair", "attempts"), "junction");
    await assert.rejects(() => runDirectRepair(options(f)), PathBoundaryError);
  });

  it("reports a worker that changed nothing, a scope violation and an unreproducible failure honestly", async () => {
    const none = await runDirectRepair(options(fixture("none"), { runWorker: worker(() => undefined) }));
    assert.equal(none.proposal.repair.status, "no_changes");
    assert.equal(none.proposal.readiness, "no_repair");
    assert.equal(none.proposal.tests.after[0]?.status, "not_run");

    const out = fixture("scope");
    const violation = await runDirectRepair(
      options(out, {
        runWorker: worker((cwd) => {
          writeFileSync(join(cwd, FILE), FIXED);
          writeFileSync(join(cwd, "README.md"), "changed\n");
          writeFileSync(join(cwd, "tests", "check.mjs"), "process.exit(0);\n");
        })
      })
    );
    assert.equal(violation.proposal.repair.status, "scope_violation");
    assert.equal(violation.proposal.tests.after[0]?.status, "not_run");
    assert.equal(violation.proposal.risk.classification, "high");
    assert.ok(violation.proposal.repair.validation?.violations.some((v) => v.path === "tests/check.mjs"));
    assert.notEqual(violation.proposal.readiness, "ready_for_review");

    let launched = false;
    const fixed = await runDirectRepair(options(fixture("fixed", FIXED), { runWorker: async (spec) => ((launched = true), worker(() => undefined)(spec, 1)) }));
    assert.equal(fixed.proposal.repair.status, "not_reproduced");
    assert.equal(launched, false);
    assert.equal(fixed.proposal.repair.worker.launched, false);
  });

  it("states that Sonar data is a main-branch baseline and that the repair itself was not analysed", async () => {
    const result = await runDirectRepair(options(fixture("sonar"), { runWorker: worker(() => undefined) }));
    assert.equal(result.proposal.sonar.analysisOfRepair, false);
    assert.match(result.proposal.sonar.statement, /has NOT run a SonarQube analysis of the repaired code/);
  });

  it("refuses to start without a recorded authorization for the exact handoff", async () => {
    const f = fixture("noauth");
    rmSync(join(f.runDir, "repair", "authorization.json"));
    await assert.rejects(() => runDirectRepair(options(f, { runWorker: worker(() => undefined) })), /no repair authorization/);
  });

  it("extracts function context from diff hunks", () => {
    assert.deepEqual(functionsFromDiff("@@ -1,3 +1,3 @@ export function estimateDelivery(a) {\n-x\n+y\n@@ -9 +9 @@\n"), ["export function estimateDelivery(a) {"]);
  });

  it("tolerates only tool byproducts, never dependency code, other directories or files inside the tool directories", () => {
    for (const [path, kind] of [["node_modules/.vite/vitest/results.json", "file"], ["node_modules/.vitest-cache", "dir"], ["node_modules/.vitest-cache/abc", "file"], [".agents", "dir"], [".tirion", "dir"]] as const) {
      assert.equal(isToolArtifact(path, kind), true, path);
    }
    for (const [path, kind] of [["node_modules/dep/index.js", "file"], ["node_modules/.vitest-cache-evil/x", "file"], [".agents/notes.md", "file"], [".tirion", "file"], ["hidden", "dir"], ["node_modules/.vite/link", "symlink"]] as const) {
      assert.equal(isToolArtifact(path, kind), false, path);
    }
  });
});

describe("worker success gates readiness", () => {
  type Behaviour = {
    exitCode?: number | null;
    signal?: NodeJS.Signals | null;
    timedOut?: boolean;
    error?: string | null;
    /** What the result file and the event stream report (they agree with each other). */
    outcome?: string;
    classification?: string;
    resultExit?: number;
    omit?: Array<"result" | "jsonl" | "audit">;
  };

  /** A fake worker that makes the approved fix and leaves behind the same evidence files Tirion and the guard leave, shaped by `behaviour`. */
  const evidenced = (behaviour: Behaviour = {}): NonNullable<DirectRepairOptions["runWorker"]> =>
    async (spec) => {
      const cwd = spec.options.cwd;
      writeFileSync(join(cwd, FILE), FIXED);
      const dir = join(cwd, "..", "worker");
      const nonce = /"--nonce",\s*"([0-9a-f]{32})"/.exec(readFileSync(join(dir, "hooks.json"), "utf8"))?.[1] ?? "";
      const outcome = behaviour.outcome ?? "completed";
      const omit = behaviour.omit ?? [];
      const model = "gpt-6-luna";
      if (!omit.includes("result")) {
        writeFileSync(join(dir, "result.json"), JSON.stringify({
          schema_version: 1, session_id: "sess_test", outcome: { status: outcome }, exit_code: behaviour.resultExit ?? (behaviour.exitCode === undefined ? 0 : behaviour.exitCode ?? 1),
          exit_classification: behaviour.classification ?? (outcome === "completed" ? "success" : "failure"), tools: { calls: 2, successes: 2, errors: 0, denials: 0 },
          permissions: { mode: "fail-on-ask" }, provider: "github_copilot", configured_model: model, effective_model: model,
          usage: { session: { provider_requests: [{ requested_provider: "github_copilot", provider_profile: "github_copilot", requested_model: model, served_model: model }] } },
          sandbox_degraded: false, approval_bypass: false
        }));
      }
      if (!omit.includes("jsonl")) {
        writeFileSync(join(dir, "events.jsonl"), `${[
          JSON.stringify({ type: "stream_header", data: { schema_version: 1, session_id: "sess_test", provider: "github_copilot" } }),
          JSON.stringify({ type: "started" }),
          JSON.stringify({ type: "run_outcome", data: { outcome: { status: outcome } } })
        ].join("\n")}\n`);
      }
      if (!omit.includes("audit")) {
        const record = (extra: Record<string, unknown>): string => JSON.stringify({ v: 1, ts: new Date().toISOString(), nonce, pid: 1, event: "PreToolUse", ...extra });
        writeFileSync(join(dir, "guard-audit.jsonl"), `${[
          record({ event: "SessionStart" }),
          record({ call_id: "c1", tool: "Edit", decision: "allow" }), record({ event: "PostToolUse", call_id: "c1", tool: "Edit", executed: true, status: "success" }),
          record({ call_id: "c2", tool: "shell", decision: "allow" }), record({ event: "PostToolUse", call_id: "c2", tool: "shell", executed: true, status: "success" })
        ].join("\n")}\n`);
      }
      return { exitCode: behaviour.exitCode === undefined ? 0 : behaviour.exitCode, signal: behaviour.signal ?? null, timedOut: behaviour.timedOut ?? false, error: behaviour.error ?? null, durationMs: 5, startedAt: new Date().toISOString() };
    };

  /** The diff and the passing checks are real and preserved, yet the proposal must not be ready and must say why. */
  const assertPreservedButNotReady = (p: RepairProposal, attemptDir: string, why: RegExp): void => {
    assert.notEqual(p.readiness, "ready_for_review");
    assert.equal(p.readiness, "needs_attention");
    assert.notEqual(p.repair.worker.successful, true);
    assert.deepEqual(p.repair.changedFiles.map((file) => file.path), [FILE], "the diff is preserved");
    assert.match(p.repair.diff, /\+export const total .*a \+ b;/);
    assert.ok(existsSync(join(attemptDir, "proposal.patch")));
    assert.equal(p.tests.after[0]?.status, "passed", "the checks really pass, and that must not make the proposal ready");
    assert.equal(p.repair.validation?.status, "passed");
    assert.equal(p.repair.authoritativeRepository?.unchanged, true);
    assert.equal(p.risk.classification, "high");
    assert.match(`${p.repair.reasons.join("; ")} ${p.headline}`, why);
    assert.ok(p.risk.escalation.some((line) => /did not complete successfully|evidence problems/.test(line)));
  };

  it("marks a repair ready only for a clean, fully evidenced Tirion success whose checks pass", async () => {
    const result = await runDirectRepair(options(fixture("ready"), { runWorker: evidenced() }));
    const p = result.proposal;
    assert.deepEqual(p.repair.worker.evidenceProblems, []);
    assert.equal(p.repair.worker.launched, true);
    assert.equal(p.repair.worker.successful, true);
    assert.equal(p.repair.worker.exitCode, 0);
    assert.equal(p.repair.worker.outcomeStatus, "completed");
    assert.equal(p.repair.status, "changes_captured");
    assert.equal(p.tests.after[0]?.status, "passed");
    assert.equal(p.readiness, "ready_for_review", JSON.stringify([p.repair.reasons, p.repair.worker.evidenceProblems]));
    assert.match(p.headline, /Awaiting human approval/);
  });

  it("does not mark a repair ready when Tirion exits non-zero, even with a valid in-scope diff and passing checks", async () => {
    // The result file and event stream consistently describe a failed run, so there is no *evidence* problem: only the outcome is bad.
    const result = await runDirectRepair(options(fixture("nonzero"), { runWorker: evidenced({ exitCode: 1, outcome: "failed", classification: "failure" }) }));
    assert.deepEqual(result.proposal.repair.worker.evidenceProblems, []);
    assert.equal(result.proposal.repair.status, "worker_unsuccessful");
    assertPreservedButNotReady(result.proposal, result.attemptDir, /exited with status 1/);
    assert.throws(() => recordDecision(result.proposalPath, "approved", ""), /cannot be approved/);
  });

  it("does not mark a repair ready when the outcome is failed although the process exit code is 0", async () => {
    const result = await runDirectRepair(options(fixture("outcome-failed"), { runWorker: evidenced({ exitCode: 0, outcome: "failed", classification: "failure", resultExit: 0 }) }));
    assert.equal(result.proposal.repair.worker.exitCode, 0);
    assert.equal(result.proposal.repair.status, "worker_unsuccessful");
    assertPreservedButNotReady(result.proposal, result.attemptDir, /outcome was "failed"/);

    const classified = await runDirectRepair(options(fixture("classified"), { runWorker: evidenced({ exitCode: 0, outcome: "completed", classification: "permission_fail" }) }));
    assert.equal(classified.proposal.repair.status, "worker_unsuccessful");
    assertPreservedButNotReady(classified.proposal, classified.attemptDir, /classified "permission_fail"/);
  });

  it("does not mark a repair ready when the worker's evidence is missing or incomplete", async () => {
    for (const [index, omit] of ([["result"], ["jsonl"], ["audit"], ["result", "jsonl", "audit"]] as const).entries()) {
      const result = await runDirectRepair(options(fixture(`miss${index}`), { runWorker: evidenced({ omit: [...omit] }) }));
      assert.ok(result.proposal.repair.worker.evidenceProblems.length > 0, `${omit.join(",")}: ${JSON.stringify([result.proposal.repair.status, result.proposal.repair.reasons, result.proposal.repair.steps])}`);
      assert.equal(result.proposal.repair.worker.successful, false, omit.join(","));
      assertPreservedButNotReady(result.proposal, result.attemptDir, /evidence/);
    }
    // Evidence that contradicts itself: the process exited 0 but the result file records a different exit.
    const contradictory = await runDirectRepair(options(fixture("contradictory"), { runWorker: evidenced({ exitCode: 0, resultExit: 3 }) }));
    assert.ok(contradictory.proposal.repair.worker.evidenceProblems.some((problem) => /disagrees/.test(problem)));
    assertPreservedButNotReady(contradictory.proposal, contradictory.attemptDir, /evidence/);
  });

  it("does not mark a repair ready when the worker timed out, was interrupted or could not run to completion", async () => {
    // Even evidence that claims success cannot rescue a run that was killed at its deadline.
    const timedOut = await runDirectRepair(options(fixture("timeout"), { runWorker: evidenced({ exitCode: 0, timedOut: true }) }));
    assert.equal(timedOut.proposal.repair.status, "worker_unsuccessful");
    assertPreservedButNotReady(timedOut.proposal, timedOut.attemptDir, /deadline and was killed/);

    const interrupted = await runDirectRepair(options(fixture("interrupted"), { runWorker: evidenced({ exitCode: null, signal: "SIGINT", outcome: "cancelled", classification: "cancelled" }) }));
    assert.equal(interrupted.proposal.repair.status, "worker_unsuccessful");
    assertPreservedButNotReady(interrupted.proposal, interrupted.attemptDir, /interrupted/);

    const errored = await runDirectRepair(options(fixture("errored"), { runWorker: evidenced({ exitCode: 0, error: "spawn failed after start" }) }));
    assert.equal(errored.proposal.repair.status, "worker_unsuccessful");
    assertPreservedButNotReady(errored.proposal, errored.attemptDir, /could not run to completion/);
  });

  it("never lets passing checks override a failed worker, and the review page refuses approval", async () => {
    const result = await runDirectRepair(options(fixture("override"), { runWorker: evidenced({ exitCode: 1, outcome: "failed", classification: "failure" }) }));
    assert.ok(result.proposal.tests.after.every((check) => check.status === "passed"));
    assert.notEqual(result.proposal.readiness, "ready_for_review");
    assert.doesNotMatch(result.proposal.headline, /Awaiting human approval/);
    const files = writeProposalArtifacts(result.proposalPath);
    assert.match(readFileSync(files.html, "utf8"), /<button disabled>Approve<\/button>/);
  });
});

describe("human decision", () => {
  const readyProposal = async (name: string): Promise<{ path: string; proposal: RepairProposal }> => {
    const result = await runDirectRepair(options(fixture(name), { runWorker: worker((cwd) => writeFileSync(join(cwd, FILE), FIXED)) }));
    return { path: result.proposalPath, proposal: result.proposal };
  };
  const setReadiness = (path: string, readiness: string): void => {
    const proposal = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    proposal.readiness = readiness;
    writeFileSync(path, JSON.stringify(proposal));
  };

  it("never approves a proposal that is not ready, records one decision, and applies nothing", async () => {
    const { path, proposal } = await readyProposal("decide");
    assert.equal(proposal.readiness, "needs_attention");
    assert.throws(() => recordDecision(path, "approved", ""), /cannot be approved/);
    assert.equal(readDecision(join(path, "..")), null);
    setReadiness(path, "ready_for_review");
    const { record } = recordDecision(path, "approved", "looks right");
    assert.equal(record?.decision, "approved");
    assert.throws(() => recordDecision(path, "rejected", ""), ReviewError);
    const stored = JSON.parse(readFileSync(join(path, "..", "decision.json"), "utf8")) as { applied: boolean; proposalSha256: string };
    assert.equal(stored.applied, false);
    assert.match(stored.proposalSha256, /^[0-9a-f]{64}$/);
    assert.match(readFileSync(join(path, "..", "proposal.html"), "utf8"), /Decision recorded: <strong>approved/);
  });

  it("serves the review page on loopback only with the token and records a rejection through the page's endpoint", async () => {
    const { path, proposal } = await readyProposal("serve");
    const server = await startReviewServer({ proposalPath: path });
    try {
      const url = new URL(server.url);
      assert.equal(url.hostname, "127.0.0.1");
      const token = url.searchParams.get("t") as string;
      assert.equal((await fetch(`${url.origin}/`)).status, 403);
      const page = await fetch(server.url);
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /id="approve"/);
      assert.match(html, /disabled/);
      const noToken = await fetch(`${url.origin}/decision`, { method: "POST", body: JSON.stringify({ decision: "rejected" }) });
      assert.equal(noToken.status, 403);
      const crossSite = await fetch(`${url.origin}/decision`, { method: "POST", headers: { origin: "http://evil.example", "x-redline-token": token }, body: JSON.stringify({ decision: "rejected" }) });
      assert.equal(crossSite.status, 403);
      const approve = await fetch(`${url.origin}/decision`, { method: "POST", headers: { "x-redline-token": token }, body: JSON.stringify({ decision: "approved" }) });
      assert.equal(approve.status, 409, "a proposal that needs attention cannot be approved");
      const reject = await fetch(`${url.origin}/decision`, { method: "POST", headers: { "x-redline-token": token }, body: JSON.stringify({ decision: "rejected", note: "no" }) });
      assert.equal(reject.status, 200);
      assert.equal(readDecision(join(path, "..") )?.decision, "rejected");
      assert.equal(proposal.approval.state, "pending");
    } finally {
      await server.close();
    }
    assert.match(renderProposalHtml(proposal, { live: false }), /Approve<\/button>/);
  });
});
