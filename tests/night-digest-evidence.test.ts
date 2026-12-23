import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { collectNightDigest } from "../src/digest/collect.ts";
import { githubUrl, timestamp } from "../src/digest/input.ts";
import { renderNightDigest } from "../src/digest/render.ts";
import { canonicalJson, sha256Hex } from "../src/repair/util.ts";
import { runsDir } from "./helpers.ts";

function withRoot(test: (root: string) => void): void {
  const root = mkdtempSync(join(runsDir, "test-digest-evidence-"));
  try { test(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function put(root: string, name: string, text: string): void {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { flag: "wx" });
}
const json = (root: string, name: string, value: unknown): void => put(root, name, JSON.stringify(value));
const lines = (root: string, name: string, values: unknown[]): void => put(root, name, values.map((value) => JSON.stringify(value)).join("\n") + "\n");
const record = (event: string, ts: string, extra: Record<string, unknown> = {}) => ({ event, ts, pid: 101, runId: "watch-acme-app", ...extra });
const node = (content: unknown) => ({ ok: true, content });
const START = "2026-01-01T00:00:00.000Z";
const END = "2026-01-01T06:00:00.000Z";
const shaA = "a".repeat(40), shaB = "b".repeat(40);

function run(root: string, id: string, pr: number, outcome: string, options: { fixture?: boolean; verification?: string } = {}): void {
  const fixture = options.fixture === true;
  const failure = {
    source: fixture ? { kind: "fixture" } : { kind: "github-api", apiUrl: "https://api.github.com" },
    repository: "acme/app", pullRequest: { number: pr, url: `https://github.com/acme/app/pull/${pr}` },
    workflow: { name: "CI", runId: 9000 + pr, runUrl: `https://github.com/acme/app/actions/runs/${9000 + pr}`, attempt: 1 },
    failedJob: { id: 7000 + pr, name: "verify", failedStep: "Test" }, changedFiles: ["src/eta.ts"]
  };
  const investigation = { category: "test", confidence: 0.9, rootCause: "Weekend calculation differs", evidence: [{ line: 42, text: "Assertion failed" }] };
  const plan = { action: outcome === "escalated" ? "escalate" : "attempt_fix", risk: "medium", policyRule: "test-rule", summary: "Inspect the date calculation", safetyRationale: "Human review required", expectedFiles: ["src/eta.ts"] };
  const sonar = { status: "available", subject: { commitSha: shaA }, analysis: { scope: "baseline_main", commitSha: shaB, commitMatch: "exact" }, qualityGate: { state: "available", data: { status: "OK" } } };
  const localization = { status: "localized", candidates: [{ path: "src/eta.ts", confirmed: true }] };
  const report = { runId: id, outcome, headline: "Investigation completed", counts: { failuresInvestigated: 1 }, sonar, localization, repairHandoff: { eligible: true, blockedReasons: [] } };
  const checkpoint = { checkpoint: { phase: "finished", state: { input: { source: fixture ? { kind: "fixture" } : { kind: "github", runId: 9000 + pr, attempt: 1, repository: "acme/app" } }, nodes: {
    load_failure: node(failure), investigate_failure: node(investigation), localize_failure: node(localization), gather_sonar_intelligence: node(sonar),
    plan_repair: node(plan), verify_plan: node({ status: options.verification ?? "passed", mode: "plan-dry-run" }), write_morning_report: node(report)
  } } } };
  json(root, `${id}/checkpoint.json`, checkpoint);
  json(root, `${id}/morning-report.json`, report);
}

function proposal(id: string, successful: boolean, status = "ready_for_review"): Record<string, unknown> {
  const after = ["lint", "typecheck", "test"].map((name) => ({ name, status: "passed", exitCode: 0 }));
  return {
    format: "redline-repair-proposal", version: 1, generatedAt: "2026-01-01T01:00:00Z", runId: id, repairId: "repair-1", planDigest: "digest-1", readiness: status,
    repair: { status: "changes_captured", reasons: [], worker: { launched: true, successful, exitCode: successful ? 0 : 1, outcomeStatus: successful ? "completed" : "failed", timedOut: false, evidenceProblems: [], guard: { guarded: true, problems: [] }, stderrTail: "" }, changedFiles: [{ path: "src/eta.ts" }], validation: { status: "passed", incomplete: [] } },
    tests: { before: [], after }, risk: { escalation: [] }
  };
}
function addProposal(root: string, id: string, name: string, value: Record<string, unknown>, decision?: "approved" | "rejected"): void {
  const dir = `${id}/repair/attempts/${name}`;
  json(root, `${dir}/proposal.json`, value);
  if (decision) json(root, `${dir}/decision.json`, { decision, decidedAt: "2026-01-01T02:00:00Z", runId: id, repairId: value.repairId, planDigest: value.planDigest, proposalSha256: sha256Hex(canonicalJson(value)) });
}
const value = (items: { label: string; value: string }[], label: string) => items.find((item) => item.label === label)?.value;

describe("Night Digest evidence accounting", () => {
  it("uses recorded UTC session bounds and deduplicates polls and incidents", () => withRoot((root) => {
    run(root, "run-one", 5, "fix_plan_verified");
    run(root, "run-two", 5, "escalated");
    const poll = record("poll.started", START);
    const started = record("run.started", START, { runId: 9005, attempt: 1, redlineRunId: "run-one" });
    lines(root, "_state/github/acme__app.watch.log.jsonl", [record("watch.started", START), poll, poll, started, started, record("poll.listed", START, { listed: 2 }), record("watch.stopped", END)]);
    const digest = collectNightDigest(root);
    assert.equal(digest.session.start, START);
    assert.equal(digest.session.end, END);
    assert.equal(digest.session.duration, "6h 0m 0s");
    assert.equal(value(digest.metrics, "Monitoring polls"), "1");
    assert.equal(value(digest.metrics, "Failures detected"), "2");
    assert.equal(value(digest.metrics, "PRs investigated"), "1");
    assert.equal(value(digest.metrics, "Verified plans"), "1");
    assert.equal(value(digest.metrics, "Escalations"), "1");
    assert.equal(digest.incidents.length, 2);
    assert.ok(digest.incidents.every((incident) => incident.source === "real"));
    assert.equal(digest.incidents[0]?.workflowUrl, "https://github.com/acme/app/actions/runs/9005");
    const html = renderNightDigest(digest);
    assert.match(html, /baseline only/i);
    assert.match(html, /commit match to failing commit: different/i);
    assert.doesNotMatch(html, /PR-specific validation[^<]*passed/i);
  }));

  it("never promotes a failed worker even when every post-repair check passed", () => withRoot((root) => {
    run(root, "run-worker", 6, "fix_plan_verified");
    addProposal(root, "run-worker", "20260101-010000-failed", proposal("run-worker", false));
    const digest = collectNightDigest(root);
    assert.equal(value(digest.metrics, "Repair attempts"), "1");
    assert.equal(value(digest.metrics, "Validated repairs"), "0");
    assert.match(digest.incidents[0]?.status ?? "", /incomplete|conflicting/i);
    assert.match(digest.attention.join(" "), /evidence/i);
    assert.match(renderNightDigest(digest), /exit code: 1/i);
  }));

  it("requires a bound human decision and separates rejected from locally validated", () => withRoot((root) => {
    run(root, "run-review", 7, "fix_plan_verified");
    addProposal(root, "run-review", "20260101-010000-good", proposal("run-review", true), "rejected");
    const digest = collectNightDigest(root);
    assert.equal(value(digest.metrics, "Validated repairs"), "1");
    assert.equal(value(digest.outcomes, "Rejected attempts"), "1");
    assert.match(digest.incidents[0]?.status ?? "", /rejected/i);
    assert.match(digest.attention.join(" "), /rejected/i);
    assert.match(renderNightDigest(digest), /does not mean changes were applied or merged/i);
  }));

  it("labels simulated interruptions and reports a successful resumed fixture separately", () => withRoot((root) => {
    run(root, "test-demo", 8, "fix_plan_verified", { fixture: true });
    lines(root, "test-demo/execution.log.jsonl", [
      record("process.started", START, { runId: "test-demo", mode: "fresh", source: { kind: "fixture" } }),
      record("interrupt.kill", START, { runId: "test-demo", stage: "investigate_failure" }),
      record("process.started", "2026-01-01T00:01:00Z", { runId: "test-demo", pid: 202, mode: "resumed", source: { kind: "fixture" } }),
      record("process.finished", "2026-01-01T00:02:00Z", { runId: "test-demo", pid: 202, mode: "resumed", status: "succeeded" })
    ]);
    lines(root, "test-demo/checkpoints.jsonl", [{ ts: START, phase: "after_superstep", superstep: 1 }]);
    const digest = collectNightDigest(root);
    assert.equal(digest.incidents[0]?.source, "fixture");
    assert.ok(digest.timeline.some((event) => /simulated interruption/i.test(event.title) && event.source === "fixture"));
    assert.match(digest.recovery.join(" "), /1 resumed process\(es\) with a recorded successful finish/i);
    assert.match(digest.recovery.join(" "), /not evidence of unattended production reliability/i);
  }));

  it("shows no failures for an observed empty poll without inventing repairs", () => withRoot((root) => {
    lines(root, "_state/github/acme__app.watch.log.jsonl", [record("watch.started", START), record("poll.started", START), record("poll.listed", START, { listed: 0 }), record("watch.stopped", END)]);
    const digest = collectNightDigest(root);
    assert.equal(value(digest.metrics, "Monitoring polls"), "1");
    assert.equal(value(digest.metrics, "Failures detected"), "0");
    assert.equal(value(digest.metrics, "Validated repairs"), "0");
    assert.equal(digest.incidents.length, 0);
  }));

  it("does not infer an end time from an unmatched watcher stop", () => withRoot((root) => {
    lines(root, "_state/github/acme__app.watch.log.jsonl", [record("watch.started", START), record("watch.stopped", END, { pid: 202 })]);
    const digest = collectNightDigest(root);
    assert.equal(digest.session.end, null);
    assert.equal(digest.session.duration, "Unavailable");
    assert.match(digest.warnings.join(" "), /no final watcher stop/i);
  }));

  it("does not count contradictory plan evidence or an unbound decision as success", () => withRoot((root) => {
    run(root, "run-conflict", 9, "fix_plan_verified", { verification: "failed" });
    const attempted = proposal("run-conflict", false);
    addProposal(root, "run-conflict", "20260101-010000-attempt", attempted);
    json(root, "run-conflict/repair/attempts/20260101-010000-attempt/decision.json", { decision: "rejected", decidedAt: END, proposalSha256: "wrong" });
    const digest = collectNightDigest(root);
    assert.equal(value(digest.metrics, "Verified plans"), "0");
    assert.equal(value(digest.outcomes, "Rejected attempts"), "0");
    assert.match(digest.attention.join(" "), /conflicts/i);
    assert.match(renderNightDigest(digest), /binding is unverified/i);
  }));

  it("does not trust a ready proposal when the worker reported a hook error", () => withRoot((root) => {
    run(root, "run-hook", 10, "fix_plan_verified");
    const attempted = proposal("run-hook", true);
    const repair = attempted.repair as { worker: { stderrTail: string } };
    repair.worker.stderrTail = "hook config exited with code 1";
    addProposal(root, "run-hook", "20260101-010000-attempt", attempted);
    const digest = collectNightDigest(root);
    assert.equal(value(digest.metrics, "Validated repairs"), "0");
    assert.match(digest.attention.join(" "), /evidence/i);
    assert.match(renderNightDigest(digest), /hook error or fatal warning/i);
  }));

  it("does not treat a malformed authorization artifact as proof that authorization is absent", () => withRoot((root) => {
    run(root, "run-missing-auth", 11, "fix_plan_verified");
    run(root, "run-malformed-auth", 12, "fix_plan_verified");
    put(root, "run-malformed-auth/repair/authorization.json", "{incomplete");
    const digest = collectNightDigest(root);
    assert.match(digest.attention.join(" "), /run-missing-auth:.*no authorization artifact/i);
    assert.match(digest.attention.join(" "), /run-malformed-auth:.*authorization status is not independently established/i);
    assert.doesNotMatch(digest.attention.find((item) => item.startsWith("run-malformed-auth:")) ?? "", /no authorization artifact/i);
    assert.match(digest.warnings.join(" "), /malformed or incomplete JSON/i);
  }));

  it("does not follow a linked repair directory", (t) => withRoot((root) => {
    run(root, "run-linked", 13, "fix_plan_verified");
    json(root, "target/attempts/attempt-one/proposal.json", proposal("run-linked", true));
    try { symlinkSync(join(root, "target"), join(root, "run-linked", "repair"), "junction"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("symbolic links are unavailable on this host"); return; }
      throw error;
    }
    const digest = collectNightDigest(root);
    assert.equal(value(digest.metrics, "Repair attempts"), "0");
    assert.match(digest.warnings.join(" "), /symbolic links|unreadable/i);
    assert.match(digest.attention.join(" "), /authorization status is not independently established/i);
  }));

  it("rejects malformed or timezone-less dates and unsafe GitHub links", () => {
    assert.equal(timestamp("2026-02-31T00:00:00Z"), null);
    assert.equal(timestamp("2026-01-01T00:00:00"), null);
    assert.equal(timestamp("2026-01-01T05:30:00+05:30"), "2026-01-01T00:00:00.000Z");
    assert.equal(githubUrl("https://github.com/acme/app/actions/runs/12345678901"), "https://github.com/acme/app/actions/runs/12345678901");
    assert.equal(githubUrl("https://github.com/acme/app?token=private"), null);
    assert.equal(githubUrl("https://attacker.example/acme/app"), null);
  });

  it("allows the public GitHub Actions origin without disclosing environment secrets in links", () => {
    const moduleUrl = new URL("../src/digest/input.ts", import.meta.url).href;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { githubUrl } from ${JSON.stringify(moduleUrl)};
      console.log(JSON.stringify([
        githubUrl("https://github.com/acme/app/actions/runs/9005"),
        githubUrl("https://github.com/acme/private-link-canary"),
        githubUrl("https://github.com/acme/%70rivate-link-canary"),
        githubUrl("https://github.com/acme/app?token=private-link-canary"),
        githubUrl("https://attacker.example/acme/app")
      ]));
    `], { encoding: "utf8", env: { ...process.env, GITHUB_SERVER_URL: "https://github.com", REDLINE_TEST_SECRET: "private-link-canary" } });
    assert.deepEqual(JSON.parse(output), ["https://github.com/acme/app/actions/runs/9005", null, null, null, null]);
  });

  it("records malformed and missing evidence instead of assuming success", () => withRoot((root) => {
    put(root, "broken/morning-report.json", "{\"outcome\":");
    put(root, "broken/execution.log.jsonl", `${JSON.stringify(record("process.started", START))}\n{bad\n`);
    const digest = collectNightDigest(root);
    assert.equal(value(digest.metrics, "Validated repairs"), "0");
    assert.equal(value(digest.outcomes, "Unresolved incidents"), "1");
    assert.match(digest.warnings.join(" "), /malformed|truncated/i);
    assert.match(digest.attention.join(" "), /missing or malformed/i);
  }));
});
