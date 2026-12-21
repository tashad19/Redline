import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { StageError } from "../src/engine/errors.ts";
import { parseInvestigation, parseLocalization, parseRepairPlan } from "../src/engine/guards.ts";
import { findEvidenceProblems } from "../src/engine/investigator/log-view.ts";
import { validateDiagnosis } from "../src/engine/investigator/validate.ts";
import { buildMorningReport, planRepair, verifyPlan } from "../src/engine/stages.ts";
import type { FailedCiRun, Investigation, RepairPlan, RunHistory } from "../src/engine/types.ts";
import { localizeFailure } from "../src/localize/localize.ts";
import { describeLocalization } from "../src/localize/report.ts";
import { RepositoryReadError, type Localization } from "../src/localize/types.ts";
import { ETA_LOG, ETA_REPOSITORY, etaFailure, failureWithLog, memoryRepository } from "./localize-helpers.ts";
import { diagnosis, investigationOf } from "./investigator-helpers.ts";

const HISTORY: RunHistory = { processes: 1, resumes: 0, reexecutedStages: [], investigatorModelCalls: 1 };
const failLine = ETA_LOG.findIndex((line) => line.startsWith(" FAIL  tests/eta.test.ts > estimateDelivery > starts counting")) + 1;

/** The investigator's diagnosis of the dispatch-api failure: correct, and unable to name the source file because the log never prints it. */
const etaInvestigation = (overrides: Partial<Investigation> = {}): Investigation =>
  investigationOf({
    category: "test",
    rootCause: "The ETA for a Saturday handover is one day early: the estimate does not start counting on Monday.",
    evidence: [{ line: failLine, text: ETA_LOG[failLine - 1] as string }],
    suspectedFiles: ["tests/eta.test.ts"],
    ...overrides
  });

const localizeWith = (extra: Record<string, string> = {}, changed: string[] = ["src/shipments/eta.ts"], failure: FailedCiRun = etaFailure(changed)) =>
  localizeFailure(failure, memoryRepository({ ...ETA_REPOSITORY, ...extra }));
const checkOf = (plan: RepairPlan, failure: FailedCiRun, investigation: Investigation, localization?: Localization, name = "scope-basis") =>
  verifyPlan(failure, investigation, plan, undefined, localization).checks.find((entry) => entry.name === name);

describe("dispatch-api regression: the ETA failure", () => {
  it("is escalated as 'cannot-localise-failure' without localization: the limitation that was found", () => {
    const failure = etaFailure();
    const plan = planRepair(failure, etaInvestigation());
    assert.equal(plan.action, "escalate");
    assert.equal(plan.policyRule, "cannot-localise-failure");
    assert.deepEqual(plan.expectedFiles, []);
  });

  it("identifies src/shipments/eta.ts from the test's own import, and plans a scoped fix", async () => {
    const failure = etaFailure();
    const localization = await localizeWith();
    const plan = planRepair(failure, etaInvestigation(), undefined, localization);
    assert.equal(plan.action, "attempt_fix");
    assert.equal(plan.policyRule, "test-fix-with-reproduction");
    assert.equal(plan.risk, "medium");
    assert.deepEqual(plan.expectedFiles, ["src/shipments/eta.ts"]);
    assert.deepEqual(plan.expectedFileBasis, [{ path: "src/shipments/eta.ts", bases: ["test_import"] }]);
    assert.match(plan.localizationNotes.join(" "), /directly imports this changed file/);
    assert.match(plan.summary, /limited to src\/shipments\/eta\.ts/);

    const verification = verifyPlan(failure, etaInvestigation(), plan, undefined, localization);
    assert.equal(verification.status, "passed", JSON.stringify(verification.checks.filter((entry) => !entry.passed)));
    assert.match(verification.checks.find((entry) => entry.name === "scope-basis")?.detail ?? "", /0 by log evidence, 1 by a verified import/);
  });

  it("holds without naming this file anywhere in the localization or engine code", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const sources = (path: string): string[] =>
      readdirSync(path, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(join(path, entry.name)) : entry.name.endsWith(".ts") ? [join(path, entry.name)] : []));
    const files = ["localize", "engine"].flatMap((name) => sources(join(import.meta.dirname, "..", "src", name)));
    assert.ok(files.length > 10);
    for (const file of files) {
      assert.doesNotMatch(readFileSync(file, "utf8"), /shipments|estimateDelivery|dispatch-api|(?<![A-Za-z])eta\.[jt]s/, `${file} must not hard-code this repository`);
    }
  });

  it("no longer rejects the reply for a source file the log never prints, but does not trust it", () => {
    const json = diagnosis({
      category: "test",
      evidence: [{ line: failLine, quote: "FAIL  tests/eta.test.ts > estimateDelivery > starts counting on Monday" }],
      suspectedFiles: ["src/shipments/eta.ts"]
    });
    const validated = validateDiagnosis(json as never, etaFailure());
    assert.deepEqual(validated.suspectedFiles, [], "the file is not log evidence");
    assert.deepEqual(validated.unverifiedSuspectedFiles, ["src/shipments/eta.ts"]);
    // The check that a log-backed file must really be in the log is unchanged.
    assert.match(findEvidenceProblems(etaFailure(), [], ["src/shipments/eta.ts"]).join(), /does not appear in the supplied log/);
    assert.deepEqual(findEvidenceProblems(etaFailure(), [], ["tests/eta.test.ts"]), []);
    const named = diagnosis({ category: "test", evidence: json.evidence as never, suspectedFiles: ["tests/eta.test.ts"] });
    assert.deepEqual(validateDiagnosis(named as never, etaFailure()).suspectedFiles, ["tests/eta.test.ts"]);
  });
});

describe("what localization may and may not unlock", () => {
  it("an unverified model hint never becomes scope, even when it names a changed file", async () => {
    const failure = etaFailure();
    const hinted = etaInvestigation({ suspectedFiles: [], unverifiedSuspectedFiles: ["src/shipments/eta.ts"] });
    const none = planRepair(failure, hinted);
    assert.deepEqual([none.action, none.policyRule, none.expectedFiles], ["escalate", "cannot-localise-failure", []]);

    const indirect = await localizeWith({ "tests/eta.test.ts": 'import "../src/server.js";\n' });
    const stillNone = planRepair(failure, hinted, undefined, indirect);
    assert.deepEqual([stillNone.action, stillNone.expectedFiles], ["escalate", []]);

    const confirmed = await localizeWith();
    const plan = planRepair(failure, hinted, undefined, confirmed);
    assert.deepEqual(plan.expectedFileBasis, [{ path: "src/shipments/eta.ts", bases: ["test_import"] }], "the basis is the import, not the hint");
  });

  it("keeps several directly imported changed files as several, never choosing one", async () => {
    const extra = {
      "src/shipments/holidays.ts": "export const H = 1;\n",
      "tests/eta.test.ts": 'import "../src/shipments/eta.js";\nimport "../src/shipments/holidays.js";\n'
    };
    const changed = ["src/shipments/eta.ts", "src/shipments/holidays.ts"];
    const failure = etaFailure(changed);
    const localization = await localizeWith(extra, changed);
    const plan = planRepair(failure, etaInvestigation(), undefined, localization);
    assert.deepEqual(plan.expectedFiles, ["src/shipments/eta.ts", "src/shipments/holidays.ts"]);
    assert.equal(plan.action, "attempt_fix");
    assert.equal(verifyPlan(failure, etaInvestigation(), plan, undefined, localization).status, "passed");
  });

  it("does not put an indirect candidate in scope: the escalation stays, with the candidate shown for a human", async () => {
    const failure = etaFailure();
    const localization = await localizeWith({ "tests/eta.test.ts": 'import "../src/server.js";\n' });
    const plan = planRepair(failure, etaInvestigation(), undefined, localization);
    assert.deepEqual([plan.action, plan.policyRule, plan.expectedFiles], ["escalate", "cannot-localise-failure", []]);
    assert.match(plan.safetyRationale, /unconfirmed candidates: src\/shipments\/eta\.ts \(indirect import\)/);
    assert.equal(verifyPlan(failure, etaInvestigation(), plan, undefined, localization).status, "passed");
  });

  it("does not put an ambiguous candidate in scope either", async () => {
    const localization = await localizeWith({ "src/shipments/eta.js": "// build output\n" });
    const plan = planRepair(etaFailure(), etaInvestigation(), undefined, localization);
    assert.deepEqual([plan.action, plan.expectedFiles], ["escalate", []]);
    assert.match(plan.localizationNotes.join(" "), /ambiguous import/);
  });

  it("keeps the existing escalation when no relationship can be established", async () => {
    const unrelated = await localizeWith({ "tests/eta.test.ts": 'import "../src/types.js";\n' });
    const plan = planRepair(etaFailure(), etaInvestigation(), undefined, unrelated);
    assert.deepEqual([plan.action, plan.policyRule], ["escalate", "cannot-localise-failure"]);
    assert.match(plan.safetyRationale, /found no changed source file imported by a failing test/);

    const unavailable = await localizeFailure(etaFailure(), memoryRepository(ETA_REPOSITORY, { fail: new RepositoryReadError("service", "GITHUB_SERVER_ERROR", "down") }));
    const outage = planRepair(etaFailure(), etaInvestigation(), undefined, unavailable);
    assert.deepEqual([outage.action, outage.policyRule], ["escalate", "cannot-localise-failure"]);
    assert.match(outage.safetyRationale, /could not run.*not a finding that no file is related/);
  });

  it("does not attempt a repair for a changed test file alone", async () => {
    const failure = etaFailure(["tests/eta.test.ts"]);
    const localization = await localizeFailure(failure, memoryRepository(ETA_REPOSITORY));
    assert.deepEqual(localization.candidates, []);
    const plan = planRepair(failure, etaInvestigation({ suspectedFiles: [] }), undefined, localization);
    assert.deepEqual([plan.action, plan.policyRule], ["escalate", "cannot-localise-failure"]);
  });

  it("is used only for a test failure", async () => {
    const localization = await localizeWith();
    const typeError = planRepair(etaFailure(), etaInvestigation({ category: "type_check", suspectedFiles: [] }), undefined, localization);
    assert.deepEqual(typeError.expectedFiles, []);
    assert.match(typeError.localizationNotes.join(" "), /only used for test failures/);
  });

  it("leaves every existing trust boundary in force for a localized file", async () => {
    const protectedRepo = { "src/auth/session.ts": "export const s = 1;\n", "tests/eta.test.ts": 'import "../src/auth/session.js";\n' };
    const failure = etaFailure(["src/auth/session.ts"]);
    const localization = await localizeWith(protectedRepo, ["src/auth/session.ts"]);
    assert.deepEqual(localization.candidates.map((candidate) => candidate.confirmed), [true]);
    const protectedPlan = planRepair(failure, etaInvestigation(), undefined, localization);
    assert.deepEqual([protectedPlan.action, protectedPlan.policyRule, protectedPlan.risk], ["escalate", "protected-path", "high"]);
    assert.equal(verifyPlan(failure, etaInvestigation(), protectedPlan, undefined, localization).status, "passed");

    const good = await localizeWith();
    const cases: [string, Partial<Investigation>, string][] = [
      ["uncertain diagnosis", { confidence: 0.5 }, "uncertain-failure"],
      ["unknown category", { category: "unknown", suspectedFiles: [] }, "uncertain-failure"],
      ["infrastructure", { category: "infrastructure", repairRisk: "low", recommendedAction: { type: "report_infrastructure", detail: "Rerun the job." } }, "infrastructure-never-modify-code"],
      ["human review requested", { humanReviewRequired: true }, "investigator-requested-review"],
      ["not a recommended repair", { recommendedAction: { type: "escalate_to_human", detail: "Look at it." } }, "investigator-did-not-recommend-repair"],
      ["dependency", { category: "dependency" }, "dependency-change-needs-approval"],
      ["high risk", { repairRisk: "high" }, "investigator-high-risk"]
    ];
    for (const [label, change, rule] of cases) {
      const plan = planRepair(etaFailure(), etaInvestigation(change), undefined, good);
      assert.equal(plan.action === "attempt_fix", false, label);
      assert.equal(plan.policyRule, rule, label);
      assert.equal(verifyPlan(etaFailure(), etaInvestigation(change), plan, undefined, good).status, "passed", label);
    }
  });

  it("ignores a localization that is inconsistent with the failure, and the verifier fails it", async () => {
    const failure = etaFailure();
    const good = await localizeWith();
    const tampered = structuredClone(good);
    tampered.candidates[0]!.links[0]!.chain[0]!.from = "tests/forged.test.ts";
    const plan = planRepair(failure, etaInvestigation(), undefined, tampered);
    assert.deepEqual([plan.action, plan.expectedFiles], ["escalate", []]);
    assert.match(plan.localizationNotes.join(" "), /ignored because it is inconsistent/);
    const result = verifyPlan(failure, etaInvestigation(), plan, undefined, tampered);
    assert.equal(result.status, "failed");
    assert.equal(result.checks.find((entry) => entry.name === "scope-basis")?.passed, false);
  });
});

describe("the verifier checks the basis of every file in scope", () => {
  it("rejects a plan that claims a verified import the localization does not confirm", async () => {
    const failure = etaFailure();
    const indirect = await localizeWith({ "tests/eta.test.ts": 'import "../src/server.js";\n' });
    const forged: RepairPlan = { ...planRepair(failure, etaInvestigation(), undefined, indirect), action: "attempt_fix", risk: "medium", expectedFiles: ["src/shipments/eta.ts"], expectedFileBasis: [{ path: "src/shipments/eta.ts", bases: ["test_import"] }] };
    assert.equal(checkOf(forged, failure, etaInvestigation(), indirect)?.passed, false);
    assert.match(checkOf(forged, failure, etaInvestigation(), indirect)?.detail ?? "", /does not confirm/);
  });

  it("rejects a file with no basis, a log claim the investigation does not make, or a test_import claim without localization", async () => {
    const failure = etaFailure();
    const good = await localizeWith();
    const plan = planRepair(failure, etaInvestigation(), undefined, good);
    assert.match(checkOf({ ...plan, expectedFileBasis: [] }, failure, etaInvestigation(), good)?.detail ?? "", /no recorded basis/);
    assert.match(checkOf({ ...plan, expectedFileBasis: [{ path: "src/shipments/eta.ts", bases: ["log"] }] }, failure, etaInvestigation(), good)?.detail ?? "", /claims log evidence the investigation does not cite/);
    assert.equal(checkOf(plan, failure, etaInvestigation(), undefined)?.passed, false, "no localization data cannot back a test_import claim");
    assert.equal(checkOf({ ...plan, category: "lint" }, failure, etaInvestigation(), good)?.passed, false);
  });

  it("passes an ordinary log-evidence plan with no localization at all (existing behaviour)", () => {
    const investigation = investigationOf();
    const plan = planRepair(failureWithLog(investigation.evidence.map((item) => item.text), ["src/cart/total.ts"], { changedFiles: ["src/cart/total.ts"] }), investigation);
    assert.deepEqual(plan.expectedFileBasis, plan.expectedFiles.map((path) => ({ path, bases: ["log"] })));
  });
});

describe("localization in checkpoints and the report", () => {
  it("survives a checkpoint round trip, and an old plan without a basis reads as log-based", async () => {
    const localization = await localizeWith();
    assert.deepEqual(parseLocalization("plan_repair", JSON.parse(JSON.stringify(localization))), localization);
    assert.throws(() => parseLocalization("plan_repair", { ...localization, status: "maybe" }), /localization\.status/);
    assert.throws(() => parseLocalization("plan_repair", { ...localization, candidates: [{ path: "a" }] }), /must be/);

    const plan = planRepair(etaFailure(), etaInvestigation(), undefined, localization);
    const old: Record<string, unknown> = JSON.parse(JSON.stringify(plan));
    delete old.expectedFileBasis;
    delete old.localizationNotes;
    const parsed = parseRepairPlan("verify_plan", old);
    assert.deepEqual(parsed.expectedFileBasis, [{ path: "src/shipments/eta.ts", bases: ["log"] }]);
    assert.deepEqual(parsed.localizationNotes, []);

    const oldInvestigation: Record<string, unknown> = JSON.parse(JSON.stringify(etaInvestigation()));
    delete oldInvestigation.unverifiedSuspectedFiles;
    assert.deepEqual(parseInvestigation("plan_repair", oldInvestigation).unverifiedSuspectedFiles, []);
  });

  it("shows the candidate, its provenance and how it affected the decision", async () => {
    const failure = etaFailure(["src/shipments/eta.ts", "src/other/util.ts", "tests/server.test.ts", "README.md"]);
    const localization = await localizeWith({ "src/other/util.ts": "export const u = 1;\n" }, failure.changedFiles, failure);
    const plan = planRepair(failure, etaInvestigation(), undefined, localization);
    const report = buildMorningReport({ runId: "r", failure, investigation: etaInvestigation(), plan, verification: verifyPlan(failure, etaInvestigation(), plan, undefined, localization), history: HISTORY, localization, markdownPath: "x", now: new Date(0) });
    assert.deepEqual(report.localization, localization);
    const text = report.markdown;
    assert.match(text, /## Failure localisation/);
    assert.match(text, /Test-to-source localization: \*\*related changed files found\*\*/);
    assert.match(text, /no model took part/);
    assert.match(text, /`tests\/eta\.test\.ts` \(L\d+.*; read\)/);
    assert.match(text, /`src\/shipments\/eta\.ts`: \*\*confirmed\*\* \(a failing test imports it directly\)/);
    assert.match(text, /from failing test `tests\/eta\.test\.ts`:\n\s+- `tests\/eta\.test\.ts` line 2 imports `\.\.\/src\/shipments\/eta\.js` → `src\/shipments\/eta\.ts`/);
    assert.match(text, /no demonstrated relationship to a failing test: `src\/other\/util\.ts`/);
    assert.match(text, /Changed test files \(never treated as the implementation\): `tests\/server\.test\.ts`/);
    assert.match(text, /not source code: `README\.md`/);
    assert.match(text, /How localisation affected the repair decision:\n\n- A failing test directly imports this changed file/);
  });

  it("says plainly when the analysis could not run, and never presents an unconfirmed candidate as confirmed", async () => {
    const down = await localizeFailure(etaFailure(), memoryRepository(ETA_REPOSITORY, { fail: new RepositoryReadError("service", "GITHUB_RATE_LIMITED", "slow down") }));
    const downText = describeLocalization(down, []).join("\n");
    assert.match(downText, /\*\*unavailable\*\* \(the analysis could not run; this is not a finding\)/);
    assert.doesNotMatch(downText, /confirmed/);

    const indirect = await localizeWith({ "tests/eta.test.ts": 'import "../src/server.js";\n' });
    const text = describeLocalization(indirect, []).join("\n");
    assert.match(text, /\*\*not confirmed\*\* \(indirect import\); needs a human/);
    assert.doesNotMatch(text, /\*\*confirmed\*\*/);
    assert.match(text, /`tests\/eta\.test\.ts` line 1 imports `\.\.\/src\/server\.js` → `src\/server\.ts`/);
    assert.match(text, /`src\/server\.ts` line 1 imports `\.\/shipments\/eta\.js` → `src\/shipments\/eta\.ts`/);
  });

  it("shows untrusted import text as inert Markdown", async () => {
    const hostile = '../src/shipments/eta.js?`<img src=x onerror=1>[click](javascript:alert(1))';
    const localization = await localizeWith({ "tests/eta.test.ts": `import "${hostile}";\n` });
    const text = describeLocalization(localization, []).join("\n");
    assert.doesNotMatch(text, /(?<!\\)</, "every < is escaped, so no HTML tag can form");
    assert.doesNotMatch(text, /\[click\]\(/, "the link syntax is broken by escaping");
    assert.match(text, /\\<img/);
  });
});
