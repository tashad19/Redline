import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, rmSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import type { RepairPlan, VerificationResult } from "../src/engine/types.ts";
import { inspectLedger, LedgerCorruptError, LedgerStateError, RepairLedger, repairLedgerPath, type Disposition } from "../src/repair/ledger.ts";
import { assertOutside, normalizeRepoPath, PathPolicyError } from "../src/repair/paths.ts";
import { AuthorizationError, authorizeRepair, authorizeScope, computePlanDigest, isWorkerProtectedPath, repairEligibilityProblems, ScopeError } from "../src/repair/policy.ts";
import { makeScenario, T0 } from "./repair-helpers.ts";

const plan = (overrides: Partial<RepairPlan> = {}): RepairPlan => ({
  category: "test",
  action: "attempt_fix",
  risk: "medium",
  humanReviewRequired: false,
  policyRule: "test-fix-with-reproduction",
  summary: "s",
  suspectedRootCause: "root",
  expectedFiles: ["src/shipments/eta.ts"],
  evidence: [{ line: 3, text: "expected '2026-12-24'" }],
  safetyRationale: "r",
  requiredVerification: [],
  sonarNotes: [],
  expectedFileBasis: [{ path: "src/shipments/eta.ts", bases: ["test_import"] }],
  localizationNotes: [],
  ...overrides
});
const verification: VerificationResult = { status: "passed", mode: "plan-dry-run", codeModified: false, checks: [], note: "" };
const failure = {
  repository: "tashad19/dispatch-api",
  commit: { sha: "7d39c02703710e60c37acf7d29a99e9b88a316b7", branch: "fix/weekend-pickup-eta" },
  pullRequest: { number: 4, title: "t", headSha: "7d39c02703710e60c37acf7d29a99e9b88a316b7", author: "a", url: "u" },
  workflow: { name: "CI", runId: 50854723871, runUrl: "u", attempt: 1, conclusion: "failure", event: "pull_request" }
};

describe("repo path normalization", () => {
  it("accepts plain repository-relative files", () => {
    assert.equal(normalizeRepoPath("src/shipments/eta.ts"), "src/shipments/eta.ts");
  });
  for (const bad of ["", "/etc/passwd", "C:/x", "src\\eta.ts", "../x.ts", "src/../x.ts", "src//x.ts", "src/*.ts", "src/x.ts:stream", "src/x.ts.", ".git/config", "src/.GIT/x", "src/\u0435ta.ts", "~/x", "src/ x.ts "]) {
    it(`rejects ${JSON.stringify(bad)}`, () => assert.throws(() => normalizeRepoPath(bad), PathPolicyError));
  }
  it("requires artifacts to be outside the worktree", () => {
    assert.throws(() => assertOutside("audit", "/work/tree/audit.jsonl", "/work/tree"), PathPolicyError);
    assert.throws(() => assertOutside("audit", "relative.jsonl", "/work/tree"), PathPolicyError);
  });
});

describe("scope authorization", () => {
  it("authorizes the planned source file with a one-file, 40-line budget", () => {
    const scope = authorizeScope(["src/shipments/eta.ts"]);
    assert.deepEqual(scope, { editable: ["src/shipments/eta.ts"], limits: { maxChangedFiles: 1, maxChangedLines: 40 } });
  });
  for (const path of ["tests/eta.test.ts", "src/eta.spec.ts", "package.json", "package-lock.json", "tsconfig.json", ".github/workflows/ci.yml", ".env", ".env.local", "AGENTS.md", ".tirion/skills/x.md", "db/migrations/001.sql", "src/auth/login.ts", "vitest.config.ts", "eslint.config.js", "CODEOWNERS", "Dockerfile"]) {
    it(`refuses to authorize the protected path ${path}`, () => assert.throws(() => authorizeScope([path]), ScopeError));
  }
  it("refuses an empty scope, globs and names that differ only by case", () => {
    assert.throws(() => authorizeScope([]), ScopeError);
    assert.throws(() => authorizeScope(["src/*.ts"]), ScopeError);
    assert.throws(() => authorizeScope(["src/a.ts", "SRC/A.ts"]), ScopeError);
  });
  it("recognises protected paths", () => {
    assert.equal(isWorkerProtectedPath("src/shipments/eta.ts"), false);
    assert.equal(isWorkerProtectedPath("tests/eta.test.ts"), true);
  });
});

describe("explicit per-repair authorization", () => {
  const digest = computePlanDigest({ failure, plan: plan() });
  it("authorizes only the exact full digest", () => {
    const granted = authorizeRepair(digest, digest, new Date(T0));
    assert.deepEqual(granted, { planDigest: digest, suppliedDigest: digest, authorizedAt: new Date(T0).toISOString(), via: "--authorize-repair" });
  });
  it("refuses a missing, empty, abbreviated or different digest", () => {
    assert.throws(() => authorizeRepair(digest, undefined), (e) => e instanceof AuthorizationError && e.message.includes(digest));
    assert.throws(() => authorizeRepair(digest, ""), AuthorizationError);
    assert.throws(() => authorizeRepair(digest, digest.slice(0, 12)), /full 64-character/);
    assert.throws(() => authorizeRepair(digest, "f".repeat(64)), /does not match/);
  });
  it("changes when what is being authorized changes", () => {
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(computePlanDigest({ failure, plan: plan() }), digest);
    assert.notEqual(computePlanDigest({ failure, plan: plan({ expectedFiles: ["src/shipments/eta.ts", "src/x.ts"] }) }), digest);
    assert.notEqual(computePlanDigest({ failure, plan: plan({ evidence: [{ line: 3, text: "different" }] }) }), digest);
    assert.notEqual(computePlanDigest({ failure: { ...failure, commit: { ...failure.commit, sha: "a".repeat(40) } }, plan: plan() }), digest);
  });
  it("reports why a verified plan is still not eligible", () => {
    assert.deepEqual(repairEligibilityProblems(plan(), verification), []);
    assert.ok(repairEligibilityProblems(plan({ action: "escalate" }), verification).length > 0);
    assert.ok(repairEligibilityProblems(plan({ risk: "high" }), verification).some((p) => /risk/.test(p)));
    assert.ok(repairEligibilityProblems(plan({ expectedFiles: ["tests/x.test.ts"] }), verification).some((p) => /protected/.test(p)));
    assert.ok(repairEligibilityProblems(plan(), { ...verification, status: "failed" }).some((p) => /verification/.test(p)));
  });
});

describe("repair ledger", () => {
  it("records the full lifecycle and persists every step", () => {
    const s = makeScenario({ stopAfter: "authorized" });
    try {
      const entry = () => inspectLedger(s.ledgerPath);
      assert.equal(s.ledger.entry.phase, "authorized");
      assert.equal(s.ledger.entry.authorization.via, "--authorize-repair");
      assert.deepEqual(s.ledger.entry.scope.editable, ["src/eta.js"]);
      s.ledger.recordLaunchIntent({
        sessionAlias: s.alias, markers: s.markers, resultFile: s.paths.result, jsonlFile: s.paths.jsonl, hookAuditPath: s.paths.audit, auditNonce: s.nonce,
        settingsFile: s.paths.settings, hooksFile: s.paths.hooks, deadlineAt: new Date(T0 + 60_000).toISOString(), tirionVersion: "v"
      });
      assert.equal(s.ledger.entry.phase, "launch_intended");
      assert.equal(s.ledger.entry.invocation.count, 1);
      const reread = entry();
      assert.ok(reread.state === "ok" && reread.entry.phase === "launch_intended" && reread.entry.artifacts.hookAuditPath === s.paths.audit);
      s.ledger.recordLaunched({ identity: s.identity, launchedAt: new Date(T0).toISOString() });
      s.ledger.recordSession({ lookup: "found", observedAt: "x", sessionId: "sess_1", status: "running" });
      assert.equal(s.ledger.entry.tirion.sessionId, "sess_1");
      s.ledger.recordExit({ code: 0, signal: null, observedAt: "x" });
      s.ledger.recordValidation({ outcome: "passed", at: "x", violationCount: 0, incompleteCount: 0, stateDigest: "d" });
      assert.equal(s.ledger.entry.phase, "validated");
      assert.throws(() => s.ledger.settle("accepted_for_verification", "not verified"), /cannot accept worker evidence/);
      s.ledger.recordRecoveryDecision({ action: "reject_and_discard", reasons: ["scope violation"], suggestedDisposition: "rejected_scope_violation", decidedAt: "x" });
      assert.throws(() => s.ledger.settle("rejected_scope_violation", "scope violation"), /settlement is disabled/);
      assert.equal(s.ledger.entry.phase, "validated");
      assert.equal(s.ledger.entry.disposition, null);
      assert.equal(s.ledger.entry.sequence, 6);
      const final = entry();
      assert.ok(final.state === "ok" && final.entry.phase === "validated" && final.entry.sequence === 6);
    } finally {
      s.cleanup();
    }
  });

  it("enforces the phase machine and never allows a second launch", () => {
    const s = makeScenario({ stopAfter: "authorized" });
    try {
      assert.throws(() => s.ledger.recordExit({ code: 0, signal: null, observedAt: "x" }), LedgerStateError);
      assert.throws(() => s.ledger.recordLaunched({ identity: s.identity, launchedAt: "x" }), /cannot go from authorized to launched/);
      const intent = { sessionAlias: s.alias, markers: s.markers, resultFile: s.paths.result, jsonlFile: s.paths.jsonl, hookAuditPath: s.paths.audit, auditNonce: s.nonce, settingsFile: s.paths.settings, hooksFile: s.paths.hooks, deadlineAt: "d", tirionVersion: null };
      s.ledger.recordLaunchIntent(intent);
      assert.throws(() => s.ledger.recordLaunchIntent(intent), /already used its one worker launch/);
      assert.throws(() => s.ledger.settle("abandoned", "test"), /settlement is disabled/);
      assert.equal(s.ledger.entry.invocation.continuationAllowed, false);
    } finally {
      s.cleanup();
    }
  });

  it("refuses every settlement disposition without changing the ledger", () => {
    const s = makeScenario({ stopAfter: "authorized" });
    try {
      const before = JSON.stringify(s.ledger.entry);
      const dispositions: Disposition[] = [
        "accepted_for_verification", "rejected_scope_violation", "rejected_unguarded", "rejected_sandbox_degraded",
        "rejected_incomplete_run", "escalated_to_human", "never_launched", "abandoned"
      ];
      for (const disposition of dispositions) {
        assert.throws(() => s.ledger.settle(disposition, "test"), LedgerStateError);
        assert.equal(JSON.stringify(s.ledger.entry), before);
      }
    } finally {
      s.cleanup();
    }
  });

  it("refuses to create a second ledger for the same repair, or one with a foreign authorization", () => {
    const s = makeScenario({ stopAfter: "authorized" });
    try {
      assert.throws(
        () => RepairLedger.create(s.ledgerPath, { repairId: "rr-test", planDigest: "ab".repeat(32), authorization: s.ledger.entry.authorization, repository: "o/r", baseSha: "x", scope: s.repo.scope, baseline: s.ledger.entry.baseline }),
        /already/ // the lock is held by this very process, which is also refused
      );
      s.ledger.close();
      assert.throws(
        () => RepairLedger.create(s.ledgerPath, { repairId: "rr-test", planDigest: "ab".repeat(32), authorization: s.ledger.entry.authorization, repository: "o/r", baseSha: "x", scope: s.repo.scope, baseline: s.ledger.entry.baseline }),
        /a repair is never created twice/
      );
      assert.throws(
        () => RepairLedger.create(join(s.repo.art, "other.json"), { repairId: "rr-other", planDigest: "cd".repeat(32), authorization: s.ledger.entry.authorization, repository: "o/r", baseSha: "x", scope: s.repo.scope, baseline: s.ledger.entry.baseline }),
        AuthorizationError
      );
    } finally {
      s.repo.cleanup();
    }
  });

  it("holds a process lock while open and takes over a lock left by a dead process", () => {
    const s = makeScenario({ stopAfter: "authorized" });
    try {
      assert.throws(() => RepairLedger.open(s.ledgerPath), /already working/);
      s.ledger.close();
      const reopened = RepairLedger.open(s.ledgerPath, { expectedRepairId: "rr-test" });
      reopened.close();
      const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
      writeFileSync(`${s.ledgerPath}.lock`, dead.stdout.trim());
      const takenOver = RepairLedger.open(s.ledgerPath);
      assert.equal(takenOver.entry.repairId, "rr-test");
      takenOver.close();
    } finally {
      s.repo.cleanup();
    }
  });

  it("rejects an invalid repair id in a path", () => {
    assert.throws(() => repairLedgerPath("/runs/x", "../evil"), LedgerStateError);
    assert.match(repairLedgerPath("/runs/x", "rr-1"), /rr-1\.ledger\.json$/);
  });
});

describe("corrupted or incomplete ledgers", () => {
  const withLedger = (body: (path: string, text: string, cleanup: () => void) => void): void => {
    const s = makeScenario();
    s.ledger.close();
    try {
      body(s.ledgerPath, readFileSync(s.ledgerPath, "utf8"), () => undefined);
    } finally {
      s.repo.cleanup();
    }
  };
  const corrupt = (path: string, reason: RegExp): void => {
    const inspection = inspectLedger(path);
    assert.equal(inspection.state, "corrupt", JSON.stringify(inspection));
    assert.match((inspection as { reason: string }).reason, reason);
    assert.throws(() => RepairLedger.open(path), LedgerCorruptError);
  };

  it("treats a truncated file (a torn write) as corrupt, never as an earlier valid state", () => {
    withLedger((path, text) => {
      writeFileSync(path, text.slice(0, Math.floor(text.length / 2)));
      corrupt(path, /not valid JSON/);
    });
  });
  it("treats an empty file as corrupt", () => {
    withLedger((path) => {
      writeFileSync(path, "");
      corrupt(path, /empty/);
    });
  });
  it("detects an edit that keeps the JSON valid but breaks the digest", () => {
    withLedger((path, text) => {
      writeFileSync(path, text.replace('"phase":"launched"', '"phase":"settled"'));
      corrupt(path, /digest mismatch/);
    });
  });
  it("detects a file that is not a Redline ledger", () => {
    withLedger((path) => {
      writeFileSync(path, JSON.stringify({ hello: "world" }));
      corrupt(path, /not a Redline repair ledger/);
    });
  });
  it("detects a ledger that belongs to a different repair", () => {
    withLedger((path) => {
      const inspection = inspectLedger(path, "rr-someone-else");
      assert.equal(inspection.state, "corrupt");
      assert.match((inspection as { reason: string }).reason, /belongs to repair rr-test/);
    });
  });
  it("keeps the previous valid state when a write was interrupted before its rename, and flags the leftover", () => {
    withLedger((path, text) => {
      writeFileSync(`${path}.tmp`, text.slice(0, 40));
      const inspection = inspectLedger(path);
      assert.equal(inspection.state, "ok");
      assert.equal((inspection as { strayTemp: boolean }).strayTemp, true);
      assert.equal((inspection as { entry: { phase: string } }).entry.phase, "launched");
    });
  });
  it("reports a missing ledger as missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "redline-ledger-"));
    try {
      mkdirSync(join(dir, "repair"));
      assert.equal(inspectLedger(join(dir, "repair", "none.json")).state, "missing");
      assert.equal(existsSync(join(dir, "repair", "none.json")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
