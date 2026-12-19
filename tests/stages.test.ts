import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { StageError } from "../src/engine/errors.ts";
import { buildMorningReport, isProtectedPath, loadFailure, planRepair, verifyPlan } from "../src/engine/stages.ts";
import type { Investigation, RepairPlan } from "../src/engine/types.ts";
import { failureWith, investigationOf, sampleFailure } from "./investigator-helpers.ts";

const sample = sampleFailure;

function plan(investigation: Investigation, failure = sample): RepairPlan {
  return planRepair(failure, investigation);
}

describe("fix planner: the trust boundary around the Investigator's diagnosis", () => {
  it("plans a medium-risk fix for a confident type error in files the PR changed", () => {
    const result = plan(investigationOf());
    assert.equal(result.action, "attempt_fix");
    assert.equal(result.risk, "medium");
    assert.deepEqual(result.expectedFiles, ["src/cart/total.ts"]);
    assert.equal(result.suspectedRootCause, investigationOf().rootCause);
    assert.deepEqual(result.requiredVerification.slice(0, 1), ["tsc --noEmit passes"]);
    assert.equal(verifyPlan(sample, investigationOf(), result).status, "passed");
  });

  it("plans a low-risk fix for a confident lint failure", () => {
    const failure = failureWith(["src/cart/format.ts", "  3:10  error  unused"], ["src/cart/format.ts"]);
    const lint = investigationOf({
      category: "lint",
      repairRisk: "low",
      evidence: [{ line: 2, text: "  3:10  error  unused" }],
      suspectedFiles: ["src/cart/format.ts"]
    });
    const result = plan(lint, failure);
    assert.equal(result.action, "attempt_fix");
    assert.equal(result.risk, "low");
  });

  it("lets the model raise the risk of a repair, never lower it", () => {
    const failure = failureWith(["src/cart/format.ts", "  3:10  error  unused"], ["src/cart/format.ts"]);
    const base = { category: "lint" as const, evidence: [{ line: 2, text: "  3:10  error  unused" }], suspectedFiles: ["src/cart/format.ts"] };
    assert.equal(plan(investigationOf({ ...base, repairRisk: "medium" }), failure).risk, "medium");
    assert.equal(plan(investigationOf({ ...base, repairRisk: "low" }), failure).risk, "low");
    // A type error is at least medium risk whatever the model says.
    assert.equal(plan(investigationOf({ repairRisk: "low" })).risk, "medium");
  });

  it("never modifies code for an infrastructure failure, even if the model asks for a repair", () => {
    const infra = investigationOf({
      category: "infrastructure",
      recommendedAction: { type: "attempt_repair", detail: "Change something." },
      repairRisk: "low",
      suspectedFiles: ["src/cart/total.ts"]
    });
    const result = plan(infra);
    assert.equal(result.action, "report_only");
    assert.deepEqual(result.expectedFiles, []);
  });

  it("escalates dependency changes regardless of what the model recommends", () => {
    const result = plan(investigationOf({ category: "dependency", repairRisk: "low" }));
    assert.equal(result.action, "escalate");
    assert.equal(result.risk, "high");
    assert.equal(result.policyRule, "dependency-change-needs-approval");
  });

  it("escalates when the fix would touch a protected path", () => {
    const failure = failureWith(["src/auth/session.ts(4,1): error TS2322: bad"], ["src/auth/session.ts"]);
    const auth = investigationOf({ evidence: [{ line: 1, text: "src/auth/session.ts(4,1): error TS2322: bad" }], suspectedFiles: ["src/auth/session.ts"] });
    const result = plan(auth, failure);
    assert.equal(result.policyRule, "protected-path");
    assert.equal(result.risk, "high");
    assert.ok(isProtectedPath("db/migrations/001_init.sql"));
    assert.equal(isProtectedPath("src/cart/total.ts"), false);
  });

  it("escalates when the model is not confident enough, even for a known category", () => {
    const result = plan(investigationOf({ confidence: 0.69 }));
    assert.equal(result.action, "escalate");
    assert.equal(result.policyRule, "uncertain-failure");
    assert.equal(plan(investigationOf({ confidence: 0.7 })).action, "attempt_fix");
  });

  it("escalates an unknown failure and reports the uncertainty", () => {
    const unknown = investigationOf({
      category: "unknown",
      confidence: 0.2,
      evidence: [],
      suspectedFiles: [],
      recommendedAction: { type: "gather_more_information", detail: "Get the full log." },
      repairRisk: "unknown",
      humanReviewRequired: true
    });
    const result = plan(unknown);
    assert.equal(result.action, "escalate");
    assert.equal(result.risk, "unknown");
    assert.equal(result.humanReviewRequired, true);
    assert.equal(verifyPlan(sample, unknown, result).status, "passed");
  });

  it("honours the investigator's request for human review, and its decision not to recommend a repair", () => {
    const review = plan(investigationOf({ humanReviewRequired: true }));
    assert.equal(review.policyRule, "investigator-requested-review");
    assert.equal(review.humanReviewRequired, true);
    const noRepair = plan(investigationOf({ recommendedAction: { type: "gather_more_information", detail: "Need the full log." } }));
    assert.equal(noRepair.policyRule, "investigator-did-not-recommend-repair");
  });

  it("escalates a repair the investigator rates high or unknown risk", () => {
    assert.equal(plan(investigationOf({ repairRisk: "high" })).policyRule, "investigator-high-risk");
    assert.equal(plan(investigationOf({ repairRisk: "unknown" })).policyRule, "investigator-high-risk");
  });

  it("escalates when no changed file is implicated", () => {
    const result = plan(investigationOf({ suspectedFiles: ["src/other/thing.ts"] }));
    assert.equal(result.policyRule, "cannot-localise-failure");
  });
});

describe("plan verification", () => {
  const investigation = investigationOf();
  const good = plan(investigation);
  const failed = (result: ReturnType<typeof verifyPlan>, name: string): boolean => result.checks.find((check) => check.name === name)?.passed === false;

  it("rejects an investigation whose evidence is not in the log (for example a tampered checkpoint)", () => {
    const forged = investigationOf({ evidence: [{ line: 4, text: "invented evidence" }] });
    assert.ok(failed(verifyPlan(sample, forged, plan(forged)), "evidence-matches-log"));
    const outOfRange = investigationOf({ evidence: [{ line: 50, text: "x" }] });
    assert.ok(failed(verifyPlan(sample, outOfRange, plan(outOfRange)), "evidence-matches-log"));
  });

  it("rejects a suspected file that is not in the log", () => {
    const forged = investigationOf({ suspectedFiles: ["src/cart/total.ts", "src/made/up.ts"] });
    assert.ok(failed(verifyPlan(sample, forged, plan(forged)), "evidence-matches-log"));
  });

  it("rejects a plan that attempts a high-risk change or one the investigator did not endorse", () => {
    assert.ok(failed(verifyPlan(sample, investigation, { ...good, risk: "high" }), "trust-boundary"));
    const review = investigationOf({ humanReviewRequired: true });
    assert.ok(failed(verifyPlan(sample, review, good), "trust-boundary"));
    const unsure = investigationOf({ confidence: 0.4 });
    assert.ok(failed(verifyPlan(sample, unsure, good), "trust-boundary"));
  });

  it("rejects a plan that is less strict than the investigation asked for", () => {
    const risky = investigationOf({ repairRisk: "high" });
    const lenient = { ...good, action: "escalate" as const, risk: "medium" as const, humanReviewRequired: true };
    assert.ok(failed(verifyPlan(sample, risky, lenient), "trust-boundary"));
  });

  it("rejects a plan that disagrees with the investigation", () => {
    assert.ok(failed(verifyPlan(sample, investigation, { ...good, category: "lint" }), "plan-matches-investigation"));
    assert.ok(failed(verifyPlan(sample, investigation, { ...good, suspectedRootCause: "something else entirely" }), "plan-matches-investigation"));
    assert.ok(failed(verifyPlan(sample, investigation, { ...good, evidence: [{ line: 1, text: sample.failedJob.log[0] ?? "" }] }), "plan-matches-investigation"));
  });

  it("rejects a plan that touches files outside the pull request", () => {
    assert.ok(failed(verifyPlan(sample, investigation, { ...good, expectedFiles: ["src/unrelated.ts"] }), "scope-within-pull-request"));
  });
});

describe("fixture loading errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "redline-fixtures-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  function codeOf(path: string): string | undefined {
    try {
      loadFailure(path);
    } catch (error) {
      assert.ok(error instanceof StageError);
      return error.code;
    }
    return undefined;
  }

  it("reports a missing fixture, invalid JSON and an invalid schema distinctly", () => {
    const badJson = join(dir, "bad.json");
    const badSchema = join(dir, "schema.json");
    writeFileSync(badJson, "{ not json");
    writeFileSync(badSchema, JSON.stringify({ schemaVersion: 1 }));
    assert.equal(codeOf(join(dir, "missing.json")), "FIXTURE_NOT_FOUND");
    assert.equal(codeOf(badJson), "FIXTURE_INVALID_JSON");
    assert.equal(codeOf(badSchema), "FIXTURE_INVALID_SCHEMA");
  });
});

describe("morning report", () => {
  const investigation = investigationOf();
  const reportFor = (scripted: boolean) => {
    const used = scripted ? investigation : investigationOf({ provenance: { ...investigation.provenance, provider: "openai:gpt-4o-mini", providerKind: "live", totalTokens: 812 } });
    const thePlan = plan(used);
    return buildMorningReport({
      runId: "r1",
      failure: sample,
      investigation: used,
      plan: thePlan,
      verification: verifyPlan(sample, used, thePlan),
      history: { processes: 2, resumes: 1, reexecutedStages: ["investigate_failure"], investigatorModelCalls: 2 },
      markdownPath: "x.md",
      now: new Date("2026-01-01T00:00:00Z")
    });
  };

  it("states the diagnosis, the investigator's provenance, the outcome and that no code was modified", () => {
    const report = reportFor(true);
    assert.equal(report.outcome, "fix_plan_verified");
    assert.equal(report.counts.plansVerified, 1);
    assert.match(report.markdown, /No code was modified/);
    assert.match(report.markdown, /type_check\*\* · confidence: 93%/);
    assert.match(report.markdown, /Root cause: The pull request introduced two TypeScript compile errors/);
    assert.match(report.markdown, /recorded replies, not a live model/);
    assert.match(report.markdown, /1 resumed from a checkpoint/);
    assert.match(report.markdown, /re-executed after an interruption or failure: investigate_failure/);
    assert.match(report.markdown, /Investigator model calls across all processes: 2/);
  });

  it("labels a live model and its token use", () => {
    const report = reportFor(false);
    assert.match(report.markdown, /`openai:gpt-4o-mini`: 1 model call, 0 repairs, 812 tokens/);
    assert.doesNotMatch(report.markdown, /recorded replies/);
  });

  it("flags a human-review request in 'Needs your attention'", () => {
    const review = investigationOf({ humanReviewRequired: true });
    const thePlan = plan(review);
    const report = buildMorningReport({
      runId: "r2",
      failure: sample,
      investigation: review,
      plan: thePlan,
      verification: verifyPlan(sample, review, thePlan),
      history: { processes: 1, resumes: 0, reexecutedStages: [], investigatorModelCalls: 1 },
      markdownPath: "x.md",
      now: new Date("2026-01-01T00:00:00Z")
    });
    assert.equal(report.outcome, "escalated");
    assert.match(report.markdown, /explicitly asked for human review/);
  });
});
