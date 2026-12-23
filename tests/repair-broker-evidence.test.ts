import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { assessBrokerJournal, brokerFindings } from "../src/repair/broker-evidence.ts";
import { BrokerJournal } from "../src/repair/broker-journal.ts";
import { applyRecoveryDecision, decideRecovery, gatherRecoveryEvidence } from "../src/repair/recovery.ts";
import { approvedEdit, makeScenario, writeCompleteRun, type Scenario } from "./repair-helpers.ts";

// Pure journal-reading tests: they need no Windows primitive and no helper. They prove what recovery concludes from a journal's
// contents; the broker's own recovery of real files is tested in repair-broker.test.ts.
const root = mkdtempSync(join(tmpdir(), "redline-broker-evidence-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
let counter = 0;

type Step = [kind: Parameters<BrokerJournal["append"]>[0], proposalId: string | null, data?: Record<string, unknown>];
function journal(steps: Step[]): string {
  const path = join(root, `j${(counter += 1)}`, "broker.journal.json");
  mkdirSync(join(path, ".."), { recursive: true });
  const j = BrokerJournal.create(path, { repairId: "r", planDigest: "a".repeat(64) });
  for (const [kind, id, data] of steps) j.append(kind, id, data ?? {});
  j.close();
  return path;
}

const P = "p".repeat(32);
const VERIFIED: Step[] = [["worker_launch_intended", null], ["worker_exited", null, { exitCode: 0 }], ["harvested", null], ["received", P], ["validated", P], ["staged", P], ["apply_intended", P], ["applied", P], ["verified", P]];

async function decide(s: Scenario, brokerJournalPath?: string) {
  const evidence = await gatherRecoveryEvidence({
    ledgerPath: s.ledgerPath,
    inspector: s.inspector,
    sessions: s.sessions,
    now: () => new Date(Date.parse("2026-12-22T10:03:00.000Z")),
    sleep: async () => undefined,
    stabilityWindowMs: 0,
    ...(brokerJournalPath ? { brokerJournalPath } : {})
  });
  return { evidence, decision: decideRecovery(evidence) };
}

describe("broker journal as recovery evidence", () => {
  it("is absent for a ledger-only repair and changes nothing", () => {
    assert.deepEqual(assessBrokerJournal(undefined), { state: "absent" });
    assert.deepEqual(assessBrokerJournal(join(root, "missing.json")), { state: "absent" });
    assert.deepEqual(brokerFindings({ state: "absent" }), { fatal: false, reasons: [] });
  });

  it("treats a corrupt, torn or foreign journal as fatal", () => {
    const path = journal(VERIFIED);
    writeFileSync(path, readFileSync(path, "utf8").slice(0, 120));
    const evidence = assessBrokerJournal(path);
    assert.equal(evidence.state, "corrupt");
    assert.equal(brokerFindings(evidence).fatal, true);
    const foreign = join(root, "foreign.json");
    writeFileSync(foreign, '{"format":"something else"}');
    assert.equal(assessBrokerJournal(foreign).state, "corrupt");
  });

  it("flags a launch whose exit was never journaled, an unresolved apply, and an escalation or rollback as fatal", () => {
    const cases: [string, Step[], RegExp][] = [
      ["no exit", [["worker_launch_intended", null]], /broker_worker_exit_unrecorded/],
      ["unresolved apply", [["worker_launch_intended", null], ["worker_exited", null], ["received", P], ["staged", P], ["apply_intended", P]], /broker_apply_unresolved/],
      ["applied but not verified", [["worker_launch_intended", null], ["worker_exited", null], ["received", P], ["staged", P], ["apply_intended", P], ["applied", P]], /broker_apply_unresolved/],
      ["escalated", [["worker_launch_intended", null], ["worker_exited", null], ["received", P], ["escalated", P]], /broker_needs_human/],
      ["rolled back", [["worker_launch_intended", null], ["worker_exited", null], ["received", P], ["rolled_back", P]], /broker_needs_human/]
    ];
    for (const [name, steps, pattern] of cases) {
      const findings = brokerFindings(assessBrokerJournal(journal(steps)));
      assert.equal(findings.fatal, true, name);
      assert.ok(findings.reasons.some((reason) => pattern.test(reason)), `${name}: ${findings.reasons.join("; ")}`);
    }
  });

  it("reports worker violations and a leftover temp file without making them fatal on their own", () => {
    const path = journal([["worker_launch_intended", null], ["worker_exited", null], ["harvested", null], ["worker_violation", null, { path: "tests/x", code: "unauthorized_modification" }]]);
    writeFileSync(`${path}.tmp`, "{}");
    const findings = brokerFindings(assessBrokerJournal(path));
    assert.equal(findings.fatal, false);
    assert.ok(findings.reasons.some((reason) => /broker_worker_violations/.test(reason)));
    assert.ok(findings.reasons.some((reason) => /broker_journal_write_interrupted/.test(reason)));
  });
});

describe("recovery decisions with a broker journal", () => {
  const run = async (body: (s: Scenario) => Promise<void>): Promise<void> => {
    const s = makeScenario();
    try {
      await body(s);
    } finally {
      s.cleanup();
    }
  };

  it("never accepts: a fully verified broker journal on a clean, complete run still escalates and says it is not an acceptance", async () => {
    await run(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      const { decision, evidence } = await decide(s, journal(VERIFIED));
      assert.equal(decision.action, "escalate_human");
      assert.notEqual(decision.suggestedDisposition, "accepted_for_verification");
      assert.ok(decision.reasons.some((reason) => /broker_journal_consistent.*not an acceptance/.test(reason)));
      assert.ok(decision.reasons.some((reason) => /evidence_integrity_unverified/.test(reason)));
      applyRecoveryDecision(s.ledger, decision, evidence);
      assert.notEqual(s.ledger.entry.phase, "settled");
    });
  });

  it("escalates, recording why, when the broker journal is corrupt, even if every other piece of evidence is clean", async () => {
    await run(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      const path = journal(VERIFIED);
      writeFileSync(path, "not a journal");
      const { decision } = await decide(s, path);
      assert.equal(decision.action, "escalate_human");
      assert.ok(decision.reasons.some((reason) => /broker_journal_corrupt/.test(reason)));
    });
  });

  it("escalates when the worker's exit was never journaled, however clean the ledger and files look", async () => {
    await run(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      const { decision } = await decide(s, journal([["worker_launch_intended", null]]));
      assert.equal(decision.action, "escalate_human");
      assert.ok(decision.reasons.some((reason) => /broker_worker_exit_unrecorded/.test(reason)));
    });
  });

  it("is unchanged when there is no broker journal", async () => {
    await run(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      const { decision } = await decide(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(!decision.reasons.some((reason) => /broker_/.test(reason)));
    });
  });
});
