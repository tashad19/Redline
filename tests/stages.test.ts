import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { StageError } from "../src/engine/errors.ts";
import { buildMorningReport, classifyFailure, loadFailure, planRepair, verifyPlan } from "../src/engine/stages.ts";
import type { FailedCiRun } from "../src/engine/types.ts";
import { sampleFixture } from "./helpers.ts";

const sample = loadFailure(sampleFixture);

function withLog(log: string[], changedFiles: string[] = sample.changedFiles): FailedCiRun {
  return { ...sample, failedJob: { ...sample.failedJob, log }, changedFiles };
}

function analyse(failure: FailedCiRun) {
  const classification = classifyFailure(failure);
  const plan = planRepair(failure, classification);
  const verification = verifyPlan(failure, classification, plan);
  return { classification, plan, verification };
}

describe("classification and planning (the trust boundary)", () => {
  it("plans a medium-risk fix for a deterministic type error in files the PR changed", () => {
    const { classification, plan, verification } = analyse(sample);
    assert.equal(classification.category, "type-check");
    assert.equal(classification.confidence, "high");
    assert.deepEqual(classification.errorCodes, ["TS2345", "TS2322"]);
    assert.equal(plan.action, "attempt_fix");
    assert.equal(plan.risk, "medium");
    assert.deepEqual(plan.expectedFiles, ["src/cart/total.ts"]);
    assert.equal(verification.status, "passed");
  });

  it("plans a low-risk fix for a lint failure", () => {
    const { classification, plan } = analyse(
      withLog(["src/cart/format.ts", "  3:10  error  'x' is defined but never used  @typescript-eslint/no-unused-vars", "✖ 1 problem (1 error, 0 warnings)"])
    );
    assert.equal(classification.category, "lint");
    assert.equal(plan.action, "attempt_fix");
    assert.equal(plan.risk, "low");
    assert.deepEqual(plan.expectedFiles, ["src/cart/format.ts"]);
  });

  it("never modifies code for an infrastructure failure", () => {
    const { classification, plan, verification } = analyse(
      withLog(["Error: The runner has received a shutdown signal.", "src/cart/total.ts mentioned in passing"])
    );
    assert.equal(classification.category, "infrastructure");
    assert.equal(plan.action, "report_only");
    assert.deepEqual(plan.expectedFiles, []);
    assert.equal(verification.status, "passed");
  });

  it("escalates dependency failures as high risk", () => {
    const { plan } = analyse(withLog(["npm error code ERESOLVE", "npm error Could not resolve dependency"]));
    assert.equal(plan.action, "escalate");
    assert.equal(plan.risk, "high");
    assert.equal(plan.policyRule, "dependency-change-needs-approval");
  });

  it("escalates when the fix would touch a protected path", () => {
    const failure = withLog(["src/auth/session.ts(4,1): error TS2322: Type 'x' is not assignable to type 'y'."], ["src/auth/session.ts"]);
    const { plan } = analyse(failure);
    assert.equal(plan.action, "escalate");
    assert.equal(plan.risk, "high");
    assert.equal(plan.policyRule, "protected-path");
  });

  it("reports uncertainty for an unknown failure instead of guessing", () => {
    const { classification, plan, verification } = analyse(withLog(["something unexpected happened"]));
    assert.equal(classification.category, "unknown");
    assert.equal(plan.action, "escalate");
    assert.equal(plan.risk, "unknown");
    assert.equal(verification.status, "passed");
  });

  it("escalates when signatures from several categories make the cause ambiguous", () => {
    const { classification, plan } = analyse(withLog(["src/cart/total.ts(1,1): error TS2322: bad", "FAIL tests/cart/total.test.ts"]));
    assert.equal(classification.confidence, "low");
    assert.equal(plan.action, "escalate");
    assert.equal(plan.policyRule, "uncertain-failure");
  });

  it("escalates when no changed file is implicated", () => {
    const { plan } = analyse(withLog(["src/other/thing.ts(1,1): error TS2322: bad"]));
    assert.equal(plan.policyRule, "cannot-localise-failure");
    assert.equal(plan.action, "escalate");
  });
});

describe("plan verification", () => {
  it("rejects a plan whose evidence is not in the log", () => {
    const { classification, plan } = analyse(sample);
    const tampered = { ...plan, evidence: [{ line: 4, text: "invented evidence" }] };
    const result = verifyPlan(sample, classification, tampered);
    assert.equal(result.status, "failed");
    assert.equal(result.checks.find((check) => check.name === "evidence-matches-log")?.passed, false);
  });

  it("rejects a plan that attempts a high-risk change", () => {
    const { classification, plan } = analyse(sample);
    const result = verifyPlan(sample, classification, { ...plan, risk: "high" });
    assert.equal(result.checks.find((check) => check.name === "trust-boundary")?.passed, false);
  });

  it("rejects a plan that touches files outside the pull request", () => {
    const { classification, plan } = analyse(sample);
    const result = verifyPlan(sample, classification, { ...plan, expectedFiles: ["src/unrelated.ts"] });
    assert.equal(result.checks.find((check) => check.name === "scope-within-pull-request")?.passed, false);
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
  it("states the outcome and that no code was modified", () => {
    const { classification, plan, verification } = analyse(sample);
    const report = buildMorningReport({
      runId: "r1",
      failure: sample,
      classification,
      plan,
      verification,
      history: { processes: 2, resumes: 1, reexecutedStages: ["plan_repair"] },
      markdownPath: "x.md",
      now: new Date("2026-01-01T00:00:00Z")
    });
    assert.equal(report.outcome, "fix_plan_verified");
    assert.equal(report.counts.plansVerified, 1);
    assert.match(report.markdown, /No code was modified/);
    assert.match(report.markdown, /1 resumed from a checkpoint/);
    assert.match(report.markdown, /re-executed after an interruption or failure: plan_repair/);
  });
});
