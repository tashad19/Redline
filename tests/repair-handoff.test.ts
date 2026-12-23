import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { FailedCiRun, RepairPlan, VerificationResult } from "../src/engine/types.ts";
import {
  authorizeVerifiedRepairHandoff,
  createRepairHandoffFromCheckpoint,
  createVerifiedRepairHandoff,
  persistVerifiedRepairHandoff,
  readVerifiedRepairHandoff,
  repairAuthorizationPath,
  repairHandoffPath,
  RepairHandoffError
} from "../src/repair/handoff.ts";
import { repairLedgerPath } from "../src/repair/ledger.ts";
import { computePlanDigest } from "../src/repair/policy.ts";
import { canonicalJson, sha256Hex } from "../src/repair/util.ts";
import { runCli, runsDir as projectRunsDir } from "./helpers.ts";
import { investigationOf, sampleFailure } from "./investigator-helpers.ts";
import { planRepair, verifyPlan } from "../src/engine/stages.ts";
import { notConfigured } from "../src/sonar/intel.ts";
import { PathBoundaryError } from "../src/engine/safe-path.ts";

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "redline-handoff-"));
  dirs.push(dir);
  return dir;
};

const runId = "eta-run";
const failure: FailedCiRun = {
  ...sampleFailure,
  source: { kind: "github-api", apiUrl: "https://api.github.com", fetchedAt: "2026-12-21T17:17:57.340Z" },
  repository: "tashad19/dispatch-api",
  commit: { sha: "7d39c02703710e60c37acf7d29a99e9b88a316b7", branch: "fix/weekend-pickup-eta" },
  pullRequest: {
    number: 4,
    title: "fix(eta): count weekend and holiday handover day as pickup day",
    headSha: "7d39c02703710e60c37acf7d29a99e9b88a316b7",
    author: "tashad19",
    url: "https://github.com/tashad19/dispatch-api/pull/4"
  },
  workflow: {
    name: "CI",
    runId: 50854723871,
    runUrl: "https://github.com/tashad19/dispatch-api/actions/runs/50854723871",
    attempt: 1,
    conclusion: "failure",
    event: "pull_request"
  }
};

const investigation = investigationOf();
const sonar = notConfigured(failure);
const basePlan = planRepair(failure, investigation, sonar);
const plan = (overrides: Partial<RepairPlan> = {}): RepairPlan => ({ ...basePlan, ...overrides });
const verificationFor = (selected: RepairPlan): VerificationResult => verifyPlan(failure, investigation, selected, sonar);
const verification = verificationFor(basePlan);

const create = (overrides: { plan?: Partial<RepairPlan>; id?: string } = {}) => {
  const selectedPlan = plan(overrides.plan);
  const selectedVerification = verificationFor(selectedPlan);
  const handoff = createVerifiedRepairHandoff({
    runId: overrides.id ?? runId,
    failure,
    investigation,
    sonar,
    plan: selectedPlan,
    verification: selectedVerification,
    now: new Date("2026-12-22T10:00:00.000Z")
  });
  assert.ok(handoff);
  return handoff;
};

function checkpoint(selectedPlan = plan(), selectedVerification = verification): unknown {
  return {
    id: "checkpoint-id",
    phase: "finished",
    completedNodeIds: ["load_failure", "investigate_failure", "localize_failure", "gather_sonar_intelligence", "plan_repair", "verify_plan", "write_morning_report"],
    nextNodeIds: [],
    state: {
      input: {},
      nodes: {
        load_failure: { content: failure },
        investigate_failure: { content: investigation },
        gather_sonar_intelligence: { content: sonar },
        localize_failure: { content: null },
        plan_repair: { content: selectedPlan },
        verify_plan: {
          content: {
            ...selectedVerification,
            checks: selectedVerification.checks.map((check) => ({ ...check }))
          }
        }
      }
    }
  };
}

function saveCheckpoint(dir: string, id = runId, selectedPlan = plan(), selectedVerification = verification): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "checkpoint.json"),
    JSON.stringify({ runId: id, workflowRunId: "omega-run", checkpoint: checkpoint(selectedPlan, selectedVerification) })
  );
}

describe("verified repair handoff", () => {
  it("retains canonical UTF-16 key ordering for persisted data", () => {
    assert.equal(canonicalJson({ "\u00e9": 4, a: 3, Z: 2, A: 1 }), '{"A":1,"Z":2,"a":3,"\u00e9":4}');
  });

  it("rejects lock paths redirected outside the handoff directory", () => {
    const dir = tempDir();
    const outside = tempDir();
    const path = repairHandoffPath(dir);
    mkdirSync(join(dir, "repair"), { recursive: true });
    symlinkSync(outside, `${path}.lock`, "junction");
    assert.throws(() => persistVerifiedRepairHandoff(path, create()), PathBoundaryError);
    assert.throws(() => authorizeVerifiedRepairHandoff(path, "unused"), PathBoundaryError);

    const otherDir = tempDir();
    const otherPath = repairHandoffPath(otherDir);
    const handoff = persistVerifiedRepairHandoff(otherPath, create());
    saveCheckpoint(otherDir);
    symlinkSync(outside, `${repairAuthorizationPath(otherPath)}.lock`, "junction");
    assert.throws(() => authorizeVerifiedRepairHandoff(otherPath, handoff.planDigest), PathBoundaryError);
  });

  it("fingerprints every field of the verified plan, not just its scope and root cause", () => {
    const digest = computePlanDigest({ failure, plan: plan() });
    assert.match(digest, /^[0-9a-f]{64}$/);
    for (const changed of [
      plan({ summary: "A different summary." }),
      plan({ humanReviewRequired: true }),
      plan({ safetyRationale: "A different rationale." }),
      plan({ requiredVerification: ["Skip tests."] }),
      plan({ sonarNotes: ["A different Sonar assessment."] }),
      plan({ expectedFileBasis: [{ path: "src/shipments/eta.ts", bases: ["log"] }] }),
      plan({ localizationNotes: ["A different localization result."] })
    ]) {
      assert.notEqual(computePlanDigest({ failure, plan: changed }), digest);
    }
  });

  it("persists and validates an atomic, self-checking handoff from a finished Omega checkpoint", () => {
    const dir = tempDir();
    const handoffPath = repairHandoffPath(dir);
    const generated = createRepairHandoffFromCheckpoint(runId, checkpoint(), new Date("2026-12-22T10:00:00.000Z"));
    assert.ok(generated);
    const persisted = persistVerifiedRepairHandoff(handoffPath, generated);
    const loaded = readVerifiedRepairHandoff(handoffPath);
    assert.equal(loaded.planDigest, persisted.planDigest);
    assert.equal(loaded.contentDigest, persisted.contentDigest);
    assert.deepEqual(loaded.plan, plan());
    assert.deepEqual(loaded.eligibilityProblems, []);
    assert.throws(() => createRepairHandoffFromCheckpoint(runId, { ...(checkpoint() as object), phase: "waiting" }), /finished checkpoint/);
    const altered = checkpoint() as { state: { nodes: { verify_plan: { content: VerificationResult } } } };
    altered.state.nodes.verify_plan.content.note = "Not the independently verified result.";
    assert.throws(() => createRepairHandoffFromCheckpoint(runId, altered), /independent verification/);
  });

  it("rejects incomplete or tampered handoffs and handoff writes with a stray temporary file", () => {
    const dir = tempDir();
    const path = repairHandoffPath(dir);
    persistVerifiedRepairHandoff(path, create());
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    (parsed.plan as Record<string, unknown>).summary = "Changed after verification.";
    writeFileSync(path, JSON.stringify(parsed));
    assert.throws(() => readVerifiedRepairHandoff(path), /content digest does not match/);

    const rehashed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const { contentDigest: _oldDigest, ...body } = rehashed;
    rehashed.contentDigest = sha256Hex(canonicalJson(body));
    writeFileSync(path, JSON.stringify(rehashed));
    assert.throws(() => readVerifiedRepairHandoff(path), /plan digest does not match/);

    writeFileSync(`${path}.tmp`, "{}");
    assert.throws(() => readVerifiedRepairHandoff(path), /incomplete temporary write/);
    assert.throws(() => persistVerifiedRepairHandoff(path, create()), /incomplete temporary write/);
  });

  it("records only exact-digest authorization, is idempotent, and never creates a worker ledger", () => {
    const dir = tempDir();
    const path = repairHandoffPath(dir);
    const handoff = persistVerifiedRepairHandoff(path, create());
    saveCheckpoint(dir);
    assert.throws(() => authorizeVerifiedRepairHandoff(path, handoff.planDigest.slice(0, 12)), /full 64-character/);
    assert.throws(() => authorizeVerifiedRepairHandoff(path, "f".repeat(64)), /does not match/);

    const first = authorizeVerifiedRepairHandoff(path, handoff.planDigest, new Date("2026-12-22T10:01:00.000Z"));
    assert.equal(first.alreadyAuthorized, false);
    assert.equal(first.record.planDigest, handoff.planDigest);
    assert.equal(first.record.handoffDigest, handoff.contentDigest);
    assert.equal(first.record.repairId, `rr-${handoff.planDigest.slice(0, 32)}`);
    assert.equal(existsSync(first.path), true);
    assert.equal(existsSync(repairLedgerPath(dir, first.record.repairId)), false);

    const repeated = authorizeVerifiedRepairHandoff(path, handoff.planDigest, new Date("2026-12-22T10:02:00.000Z"));
    assert.equal(repeated.alreadyAuthorized, true);
    assert.equal(repeated.record.createdAt, first.record.createdAt);
    assert.throws(
      () => persistVerifiedRepairHandoff(path, create({ plan: { summary: "A changed plan." } })),
      /cannot replace a handoff after its authorization/
    );
    assert.equal(repairAuthorizationPath(path), first.path);
  });

  it("does not authorize blocked plans or a corrupted authorization record", () => {
    const dir = tempDir();
    const path = repairHandoffPath(dir);
    const blocked = create({ plan: { action: "report_only" } });
    persistVerifiedRepairHandoff(path, blocked);
    saveCheckpoint(dir, runId, plan({ action: "report_only" }), verificationFor(plan({ action: "report_only" })));
    assert.throws(() => authorizeVerifiedRepairHandoff(path, blocked.planDigest), /not eligible/);

    const eligible = create({ id: "another-run" });
    const otherPath = repairHandoffPath(join(dir, "another-run"));
    persistVerifiedRepairHandoff(otherPath, eligible);
    saveCheckpoint(join(dir, "another-run"), "another-run");
    const record = authorizeVerifiedRepairHandoff(otherPath, eligible.planDigest);
    const stored = JSON.parse(readFileSync(record.path, "utf8")) as Record<string, unknown>;
    stored.planDigest = "0".repeat(64);
    writeFileSync(record.path, JSON.stringify(stored));
    assert.throws(() => authorizeVerifiedRepairHandoff(otherPath, eligible.planDigest), /content digest does not match/);
  });

  it("exports and authorizes through the CLI without investigator or GitHub credentials", async () => {
    mkdirSync(projectRunsDir, { recursive: true });
    const runsDir = mkdtempSync(join(projectRunsDir, "test-handoff-"));
    dirs.push(runsDir);
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "checkpoint.json"),
      JSON.stringify({
        runId,
        workflowRunId: "omega-run",
        checkpoint: {
          id: "checkpoint-id",
          phase: "finished",
          completedNodeIds: ["load_failure", "investigate_failure", "localize_failure", "gather_sonar_intelligence", "plan_repair", "verify_plan", "write_morning_report"],
          nextNodeIds: [],
          state: {
            input: {},
            nodes: {
              load_failure: { content: failure },
              investigate_failure: { content: investigation },
              gather_sonar_intelligence: { content: sonar },
              localize_failure: { content: null },
              plan_repair: { content: basePlan },
              verify_plan: { content: verification }
            }
          }
        }
      })
    );

    const exported = await runCli(["--export-repair-handoff", "--run-id", runId, "--runs-dir", runsDir]);
    assert.equal(exported.code, 0, exported.stderr);
    assert.match(exported.stdout, /eligibility:\s+eligible/);
    assert.match(exported.stdout, /worker:\s+not launched/);
    const handoff = readVerifiedRepairHandoff(repairHandoffPath(runDir));

    const authorized = await runCli(["--authorize-repair", handoff.planDigest, "--run-id", runId, "--runs-dir", runsDir]);
    assert.equal(authorized.code, 0, authorized.stderr);
    assert.match(authorized.stdout, /authorization:/);
    assert.match(authorized.stdout, /worker:\s+not launched/);
    assert.equal(existsSync(repairAuthorizationPath(repairHandoffPath(runDir))), true);

    const repeat = await runCli(["--authorize-repair", handoff.planDigest, "--run-id", runId, "--runs-dir", runsDir]);
    assert.equal(repeat.code, 0, repeat.stderr);
    assert.match(repeat.stdout, /already recorded/);

    const noRunId = await runCli(["--authorize-repair", handoff.planDigest, "--runs-dir", runsDir]);
    assert.equal(noRunId.code, 2);
    assert.match(noRunId.stderr, /require --run-id/);
  });
});
