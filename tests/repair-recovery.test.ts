import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { applyRecoveryDecision, decideRecovery, gatherRecoveryEvidence, type RecoveryDecision, type RecoveryEvidence } from "../src/repair/recovery.ts";
import { RepairLedger } from "../src/repair/ledger.ts";
import type { ProcessInfo } from "../src/repair/process-identity.ts";
import { assessResultFile } from "../src/repair/run-evidence.ts";
import { canonicalJson, sha256Hex } from "../src/repair/util.ts";
import { approvedEdit, audit, healthyAudit, makeScenario, sessionFound, T0, writeCompleteRun, writeJsonl, writeResult, type Scenario } from "./repair-helpers.ts";

type Run = { evidence: RecoveryEvidence; decision: RecoveryDecision };

async function recover(s: Scenario, options: { sleep?: () => Promise<void>; nowMs?: number } = {}): Promise<Run> {
  const evidence = await gatherRecoveryEvidence({
    ledgerPath: s.ledgerPath,
    inspector: s.inspector,
    sessions: s.sessions,
    now: () => new Date(options.nowMs ?? T0 + 180_000),
    sleep: options.sleep ?? (async () => undefined),
    stabilityWindowMs: 0
  });
  return { evidence, decision: decideRecovery(evidence) };
}

async function scenario(body: (s: Scenario) => Promise<void> | void, options: Parameters<typeof makeScenario>[0] = {}): Promise<void> {
  const s = makeScenario(options);
  try {
    await body(s);
  } finally {
    s.cleanup();
  }
}

const hasReason = (decision: RecoveryDecision, pattern: RegExp): boolean => decision.reasons.some((reason) => pattern.test(reason));
const neverContinues = (decision: RecoveryDecision): void => {
  assert.equal(decision.continuationAllowed, false);
  assert.ok(!/resume|continue/.test(decision.action), `unexpected action ${decision.action}`);
};

describe("recovery: a finished worker", () => {
  it("escalates even a complete, guarded, in-scope run without independently trusted evidence", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human", decision.reasons.join("; "));
      assert.ok(hasReason(decision, /evidence_integrity_unverified/));
      assert.ok(hasReason(decision, /provider_request_completeness_unverified/));
      neverContinues(decision);
    });
  });

  it("rejects a complete run that edited an unauthorized source file", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeFileSync(s.repo.at("src/other.js"), "export const other = 9;\n");
      writeCompleteRun(s);
      const { decision } = await recover(s);
      assert.equal(decision.action, "reject_and_discard");
      assert.equal(decision.suggestedDisposition, "rejected_scope_violation");
      assert.ok(hasReason(decision, /unauthorized_modification src\/other\.js/));
    });
  });

  it("rejects a complete run that modified a protected file", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      appendFileSync(s.repo.at("tests/eta.test.js"), "// weakened\n");
      writeCompleteRun(s);
      const { decision } = await recover(s);
      assert.equal(decision.action, "reject_and_discard");
      assert.ok(hasReason(decision, /protected_file_modified tests\/eta\.test\.js/));
    });
  });

  it("rejects a generated file, an ignored file and a junction even though the run looks successful", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeFileSync(s.repo.at("tests/injected.txt"), "x");
      writeFileSync(s.repo.at("debug.log"), "x");
      writeCompleteRun(s);
      const { decision } = await recover(s);
      assert.equal(decision.action, "reject_and_discard");
      assert.ok(hasReason(decision, /untracked_file_created/) && hasReason(decision, /ignored_file_created|2 violation/));
    });
  });

  it("escalates a successful run that changed nothing", async () => {
    await scenario(async (s) => {
      writeCompleteRun(s);
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /worker_made_no_changes/));
    });
  });

  it("escalates a complete but unsuccessful run and does not continue it", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeResult(s.paths.result, s, { exit_code: 1, exit_classification: "permission_fail", outcome: { status: "failed" } });
      writeJsonl(s.paths.jsonl, s, { runOutcome: { status: "failed" } });
      healthyAudit(s);
      s.ledger.recordExit({ code: 1, signal: null, observedAt: "x" });
      s.sessions.observation = sessionFound(s);
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /worker_unsuccessful: permission_fail/) && hasReason(decision, /continuation_not_enabled/));
      neverContinues(decision);
    });
  });

  it("rejects a result that reports sandbox_degraded", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      writeResult(s.paths.result, s, { sandbox_degraded: true });
      const { decision } = await recover(s);
      assert.equal(decision.action, "reject_and_discard");
      assert.equal(decision.suggestedDisposition, "rejected_sandbox_degraded");
    });
  });

  it("rejects a result that reports approval_bypass or a permissive permission mode", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      writeResult(s.paths.result, s, { approval_bypass: true });
      assert.equal((await recover(s)).decision.action, "reject_and_discard");
      writeResult(s.paths.result, s, { permissions: { mode: "auto-approve-ask" } });
      assert.equal((await recover(s)).decision.action, "reject_and_discard");
    });
  });

  it("escalates a run when provider model evidence is missing or indicates fallback", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      writeResult(s.paths.result, s, { usage: {} });
      assert.ok(hasReason((await recover(s)).decision, /provider request evidence is missing/));
      writeResult(s.paths.result, s, { effective_model: "claude-sonnet-5.5" });
      const decision = (await recover(s)).decision;
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /effective model must be gpt-6-luna/));
    });
  });

  it("does not accept an omitted request even if the remaining request matches", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      writeResult(s.paths.result, s, { usage: { session: {
        provider_request_attempts: 2,
        provider_requests: [{ requested_provider: "github_copilot", provider_profile: "github_copilot", requested_model: "gpt-6-luna", served_model: "gpt-6-luna" }]
      } } });
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /provider_request_completeness_unverified/));
    });
  });

  it("does not accept evidence changed by another same-user process during recovery", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      const original = JSON.parse(readFileSync(s.paths.result, "utf8")) as Record<string, unknown>;
      original.final_text = "changed by another process";
      const { evidence, decision } = await recover(s, { sleep: async () => {
        const script = "const fs=require('node:fs');fs.writeFileSync(process.argv[1],process.argv[2]);fs.appendFileSync(process.argv[3],process.argv[4]);";
        const child = spawnSync(process.execPath, ["-e", script, s.paths.result, JSON.stringify(original), s.paths.audit, "\n"], { encoding: "utf8" });
        assert.equal(child.status, 0, child.stderr);
      } });
      assert.equal(evidence.result.state, "ok", "the initial read occurred before the other process changed the file");
      assert.match(readFileSync(s.paths.result, "utf8"), /changed by another process/);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /evidence_integrity_unverified/));
    });
  });

  it("does not accept matching evidence read through a junction", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      const target = join(s.repo.art, "evidence-target");
      const link = join(s.repo.art, "evidence-link");
      mkdirSync(target);
      writeFileSync(join(target, "result.json"), readFileSync(s.paths.result));
      symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
      const { evidence } = await recover(s);
      const redirected = assessResultFile(join(link, "result.json"));
      assert.equal(redirected.state, "ok");
      const decision = decideRecovery({ ...evidence, result: redirected });
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /evidence_integrity_unverified/));
    });
  });

  it("does not accept evidence with an unverified NTFS alternate data stream", async (t) => {
    if (process.platform !== "win32") return t.skip("NTFS alternate data streams require Windows");
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      try {
        writeFileSync(`${s.paths.result}:redline-probe`, "unverified stream");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EINVAL" || code === "ENOTSUP" || code === "ENOENT") return t.skip(`alternate streams unavailable: ${code}`);
        throw error;
      }
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /evidence_integrity_unverified/));
    });
  });
});

describe("recovery: guard evidence", () => {
  it("treats a missing SessionStart heartbeat as an unguarded run", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      rmSync(s.paths.audit);
      for (let i = 1; i <= 3; i += 1) audit(s.paths.audit, s.nonce, [{ event: "PreToolUse", call_id: `c${i}`, decision: "allow" }]);
      const { decision } = await recover(s);
      assert.equal(decision.action, "reject_and_discard");
      assert.equal(decision.suggestedDisposition, "rejected_unguarded");
      assert.ok(hasReason(decision, /no SessionStart heartbeat/));
    });
  });

  it("treats hooks that never ran (disabled through settings, so no audit file at all) as unguarded", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      rmSync(s.paths.audit);
      const { decision } = await recover(s);
      assert.equal(decision.action, "reject_and_discard");
      assert.ok(hasReason(decision, /the guard wrote no audit file: it never ran/));
    });
  });

  it("treats an audit that covers fewer calls than the worker made as unguarded", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      writeResult(s.paths.result, s, { tools: { calls: 9, successes: 9, errors: 0, denials: 0 } });
      const { decision } = await recover(s);
      assert.equal(decision.action, "reject_and_discard");
      assert.ok(hasReason(decision, /covers 3 calls but the worker made 9/));
    });
  });

  it("treats a call that executed without an audited allow as unguarded", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      audit(s.paths.audit, s.nonce, [{ event: "PostToolUse", call_id: "ghost", tool: "PowerShell", executed: true }]);
      const { decision } = await recover(s);
      assert.equal(decision.action, "reject_and_discard");
      assert.ok(hasReason(decision, /call ghost .* executed without an audited allow decision/));
    });
  });

  it("treats an audit from another run (wrong nonce) and a guard error as unguarded", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      audit(s.paths.audit, "f".repeat(32), [{ event: "SessionStart" }]);
      assert.equal((await recover(s)).decision.action, "reject_and_discard");
      rmSync(s.paths.audit);
      healthyAudit(s);
      audit(s.paths.audit, s.nonce, [{ event: "GuardError", reason: "boom" }]);
      assert.ok(hasReason((await recover(s)).decision, /guard reported an internal error/));
    });
  });

  it("treats a torn audit line as unguarded rather than ignoring it", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      appendFileSync(s.paths.audit, '{"v":1,"ts":"x","nonce":"');
      const { decision } = await recover(s);
      assert.equal(decision.action, "reject_and_discard");
      assert.ok(hasReason(decision, /unparseable line/));
    });
  });
});

describe("recovery: completion evidence must agree", () => {
  it("escalates when the result file is missing", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      rmSync(s.paths.result);
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /result file is missing/));
      assert.equal(decision.suggestedDisposition, "rejected_incomplete_run");
      neverContinues(decision);
    });
  });

  it("escalates a truncated result and a corrupted completed JSONL stream", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      writeFileSync(s.paths.result, '{"schema_version":1,');
      let decision = (await recover(s)).decision;
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /result file is unreadable/));
      writeResult(s.paths.result, s);
      appendFileSync(s.paths.jsonl, '{"type":');
      decision = (await recover(s)).decision;
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /unparseable JSONL|incomplete final record/));
    });
  });

  it("does not settle after a child exits during result and JSONL persistence", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      const script = "const fs=require('node:fs');fs.writeFileSync(process.argv[1],'{\"schema_version\":1,');fs.writeFileSync(process.argv[2],'{\"type\":\"run_outcome\"');process.exit(27);";
      const child = spawnSync(process.execPath, ["-e", script, s.paths.result, s.paths.jsonl], { encoding: "utf8" });
      assert.equal(child.status, 27, child.stderr);
      healthyAudit(s);
      s.ledger.recordExit({ code: child.status, signal: child.signal, observedAt: new Date(T0 + 120_000).toISOString() });
      s.sessions.observation = sessionFound(s);
      const { decision, evidence } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /result file is unreadable/));
      applyRecoveryDecision(s.ledger, decision, evidence);
      assert.notEqual(s.ledger.entry.phase, "settled");
      assert.equal(s.ledger.entry.disposition, null);
    });
  });

  it("escalates when the JSONL stream has no run_outcome event", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      writeJsonl(s.paths.jsonl, s, { runOutcome: null, tornTail: true });
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /no run_outcome event/));
    });
  });

  it("escalates when the exit status disagrees with the result file", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s, { exitCode: 1, resultExit: 0 });
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /exit status 1 disagrees with the result file's exit_code 0/));
    });
  });

  it("escalates when run_outcome and the result file disagree, or name different sessions", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      writeJsonl(s.paths.jsonl, s, { runOutcome: { status: "cancelled" } });
      assert.ok(hasReason((await recover(s)).decision, /run_outcome says "cancelled"/));
      writeJsonl(s.paths.jsonl, s);
      writeResult(s.paths.result, s, { session_id: "sess_other" });
      assert.ok(hasReason((await recover(s)).decision, /different sessions|not the recorded/));
    });
  });

  it("escalates when the process exit status was never observed (the parent died)", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeResult(s.paths.result, s);
      writeJsonl(s.paths.jsonl, s);
      healthyAudit(s);
      s.sessions.observation = sessionFound(s);
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /exit status was not observed/));
    });
  });
});

describe("recovery: process identity", () => {
  const withDescendant = (s: Scenario): ProcessInfo => ({ pid: 4100, ppid: s.actual.pid, name: "powershell.exe", createdMs: T0 + 5_000, commandLine: "powershell.exe -NoProfile" });

  it("waits for a live worker whose identity matches the ledger, including its descendants", async () => {
    await scenario(async (s) => {
      s.inspector.processes = [s.launcher, s.actual, withDescendant(s)];
      const { decision, evidence } = await recover(s);
      assert.equal(decision.action, "wait_for_worker");
      assert.deepEqual(decision.workerPids.sort(), [4001, 4002, 4100]);
      assert.ok(evidence.processes.ok && evidence.processes.evidence.launcher === "match" && evidence.processes.evidence.actual === "match");
      neverContinues(decision);
    });
  });

  it("asks for termination, never a timeout-as-proof assumption, once a live worker is past its deadline", async () => {
    await scenario(async (s) => {
      s.inspector.processes = [s.launcher, s.actual];
      const { decision } = await recover(s, { nowMs: T0 + 16 * 60_000 + 60_000 });
      assert.equal(decision.action, "terminate_worker_then_reassess");
      assert.ok(hasReason(decision, /a timeout is not proof of exit/));
    });
  });

  it("asks for termination immediately when a live worker has already violated the scope", async () => {
    await scenario(async (s) => {
      s.inspector.processes = [s.launcher, s.actual];
      writeFileSync(s.repo.at("src/other.js"), "export const other = 9;\n");
      const { decision } = await recover(s);
      assert.equal(decision.action, "terminate_worker_then_reassess");
      assert.equal(decision.suggestedDisposition, "rejected_scope_violation");
    });
  });

  it("does not mistake a process that reuses the launcher's pid for the worker", async () => {
    await scenario(async (s) => {
      const reused: ProcessInfo = { pid: s.launcher.pid, ppid: 1, name: "chrome.exe", createdMs: T0 + 900_000, commandLine: "chrome.exe --type=renderer" };
      s.inspector.processes = [reused];
      s.sessions.observation = sessionFound(s, "running");
      const { decision, evidence } = await recover(s);
      assert.ok(evidence.processes.ok && evidence.processes.evidence.launcher === "pid_reused");
      assert.equal(decision.action, "escalate_human");
      assert.deepEqual(decision.workerPids, []);
      assert.ok(hasReason(decision, /pid_reuse: pid 4001 now belongs to a different process \(chrome\.exe\)/));
      assert.notEqual(decision.action, "wait_for_worker");
    });
  });

  it("treats a same-pid, same-start-time process with a different command line as contradictory evidence", async () => {
    await scenario(async (s) => {
      s.inspector.processes = [{ ...s.launcher, commandLine: "tirion.exe --something-else" }];
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /process_identity_contradictory/));
    });
  });

  it("escalates when a recorded pid is alive but its command line cannot be read", async () => {
    await scenario(async (s) => {
      s.inspector.processes = [{ ...s.launcher, commandLine: null }];
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /process_identity_unverifiable/));
    });
  });

  it("finds an orphaned Tirion process whose launcher has died, and waits for it", async () => {
    await scenario(async (s) => {
      const orphan: ProcessInfo = { ...s.actual, pid: 7777, ppid: 31337, createdMs: T0 + 1_300 };
      s.inspector.processes = [orphan];
      const { decision } = await recover(s);
      assert.equal(decision.action, "wait_for_worker");
      assert.deepEqual(decision.workerPids, [7777]);
      assert.ok(hasReason(decision, /orphaned_worker/));
      const late = await recover(s, { nowMs: T0 + 20 * 60_000 });
      assert.equal(late.decision.action, "terminate_worker_then_reassess");
    });
  });

  it("does not treat an unrelated Tirion process (different session) as the worker", async () => {
    await scenario(async (s) => {
      const stranger: ProcessInfo = { pid: 8888, ppid: 1, name: "tirion.exe", createdMs: T0 + 2_000, commandLine: `"C:\\tirion\\tirion.exe" -C C:\\other --session-id someone-else` };
      s.inspector.processes = [stranger];
      s.sessions.observation = sessionFound(s, "running");
      const { decision } = await recover(s);
      assert.deepEqual(decision.workerPids, []);
      assert.equal(decision.action, "escalate_human");
    });
  });

  it("escalates when the process table cannot be read", async () => {
    await scenario(async (s) => {
      s.inspector.failWith = "access denied";
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /process_table_unreadable: access denied/));
    });
  });

  it("still waits for descendants that outlive their parents (pure decision over crafted evidence)", async () => {
    await scenario(async (s) => {
      s.inspector.processes = [];
      const { evidence } = await recover(s);
      assert.ok(evidence.processes.ok);
      const crafted: RecoveryEvidence = { ...evidence, processes: { ok: true, evidence: { ...evidence.processes.evidence, descendants: [withDescendant(s)] } } };
      const decision = decideRecovery(crafted);
      assert.equal(decision.action, "wait_for_worker");
      assert.ok(hasReason(decision, /worker_descendants_running/));
    });
  });
});

describe("recovery: sessions", () => {
  it("never trusts a stale 'running' session when no worker process exists", async () => {
    await scenario(async (s) => {
      s.sessions.observation = sessionFound(s, "running");
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /stale_running_session/));
      assert.ok(hasReason(decision, /continuation_not_enabled/));
      neverContinues(decision);
    });
  });

  it("escalates a stale session even when the worktree holds an in-scope change", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      s.sessions.observation = sessionFound(s, "running");
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.notEqual(decision.suggestedDisposition, "accepted_for_verification");
    });
  });

  it("escalates a finished run whose session still says running", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      s.sessions.observation = sessionFound(s, "running");
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /session_status_contradicts_completion/));
    });
  });

  it("escalates an unknown session id and never resumes or recreates it", async () => {
    await scenario(async (s) => {
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /unknown_session_id/) && hasReason(decision, /never resumed or recreated/));
      neverContinues(decision);
    });
  });

  it("escalates when the alias now names a different session, a different directory, or the lookup fails", async () => {
    await scenario(async (s) => {
      s.ledger.recordSession(sessionFound(s));
      s.sessions.observation = { ...sessionFound(s), sessionId: "sess_ffffffffffffffff" };
      assert.ok(hasReason((await recover(s)).decision, /session_id_mismatch/));
      s.sessions.observation = { ...sessionFound(s), cwd: "C:\\somewhere\\else" };
      assert.ok(hasReason((await recover(s)).decision, /session_cwd_mismatch/));
      s.sessions.observation = { lookup: "error", observedAt: "x", error: "tirion exited 1" };
      assert.ok(hasReason((await recover(s)).decision, /session_lookup_failed/));
      s.sessions.observation = { throws: "spawn failed" };
      assert.ok(hasReason((await recover(s)).decision, /session_lookup_failed: spawn failed/));
    });
  });

  it("reports a launch that left no trace as never launched, but still escalates (no automatic relaunch)", async () => {
    await scenario(
      async (s) => {
        const { decision } = await recover(s);
        assert.equal(decision.action, "escalate_human");
        assert.equal(decision.suggestedDisposition, "never_launched");
        assert.ok(hasReason(decision, /no_launch_detected/));
      },
      { stopAfter: "intent" }
    );
  });

  it("reports an authorized repair that was never launched, and a changed worktree without a launch as suspicious", async () => {
    await scenario(
      async (s) => {
        const first = await recover(s);
        assert.equal(first.decision.action, "escalate_human");
        assert.equal(first.decision.suggestedDisposition, "never_launched");
        approvedEdit(s.repo);
        const second = await recover(s);
        assert.equal(second.decision.suggestedDisposition, "escalated_to_human");
        assert.ok(hasReason(second.decision, /worktree_or_session_changed_without_a_recorded_launch/));
      },
      { stopAfter: "authorized" }
    );
  });
});

describe("recovery: the worktree during recovery", () => {
  it("escalates when the worktree changes between the two inspections although no worker is alive", async () => {
    await scenario(async (s) => {
      writeCompleteRun(s);
      let slept = 0;
      const { decision, evidence } = await recover(s, {
        sleep: async () => {
          slept += 1;
          approvedEdit(s.repo);
        }
      });
      assert.equal(slept, 1);
      assert.ok(evidence.worktree.ok && evidence.worktree.stable === false);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /worktree_changing_without_a_live_worker/));
    });
  });

  it("escalates when the saved baseline is missing or has been replaced", async () => {
    await scenario(async (s) => {
      writeCompleteRun(s);
      writeFileSync(s.ledger.entry.baseline.file, "{}");
      const { decision } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /worktree_state_unreadable/));
    });
  });

  it("escalates when the validator cannot establish the complete state", async () => {
    await scenario(async (s) => {
      writeCompleteRun(s);
      const evidence = await gatherRecoveryEvidence({ ledgerPath: s.ledgerPath, inspector: s.inspector, sessions: s.sessions, now: () => new Date(T0 + 180_000), sleep: async () => undefined, stabilityWindowMs: 0, limits: { maxEntries: 2, maxFileBytes: 10, maxTotalBytes: 10, maxGitMetadataFiles: 10 } });
      const decision = decideRecovery(evidence);
      assert.equal(decision.action, "escalate_human");
      assert.ok(hasReason(decision, /worktree_state_incomplete/));
    });
  });
});

describe("recovery: the ledger", () => {
  it("escalates, trusting nothing, when the ledger is corrupt or missing", async () => {
    await scenario(async (s) => {
      writeFileSync(s.ledgerPath, '{"format":"redline-repair-ledger","version":1,');
      const corrupt = await recover(s);
      assert.equal(corrupt.decision.action, "escalate_human");
      assert.ok(hasReason(corrupt.decision, /ledger_corrupt/));
      assert.equal(corrupt.decision.suggestedDisposition, null);
      rmSync(s.ledgerPath);
      const missing = await recover(s);
      assert.ok(hasReason(missing.decision, /ledger_missing/));
    });
  });

  it("escalates, rather than accepting, a healthy run when a ledger write was interrupted", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      writeFileSync(`${s.ledgerPath}.tmp`, "{partial");
      const { decision } = await recover(s);
      assert.ok(hasReason(decision, /ledger_write_interrupted/));
      assert.ok(hasReason(decision, /ledger_write_ambiguous/));
      assert.equal(decision.action, "escalate_human");
    });
  });

  it("reports a legacy settled repair without reconsidering it", async () => {
    await scenario(async (s) => {
      const stored = JSON.parse(readFileSync(s.ledgerPath, "utf8")) as Record<string, unknown>;
      const entry = stored.entry as Record<string, unknown>;
      entry.phase = "settled";
      entry.disposition = { value: "abandoned", reason: "legacy", at: new Date(T0).toISOString() };
      const { digest: _digest, ...body } = stored;
      stored.digest = sha256Hex(canonicalJson(body));
      writeFileSync(s.ledgerPath, JSON.stringify(stored));
      const { decision } = await recover(s);
      assert.equal(decision.action, "already_settled");
      assert.equal(decision.suggestedDisposition, "abandoned");
      s.ledger.close();
      const legacy = RepairLedger.open(s.ledgerPath);
      try {
        assert.throws(() => legacy.recordSession({ lookup: "not_found", observedAt: "x" }), /final/);
      } finally {
        legacy.close();
      }
    });
  });

  it("does not advertise a legacy accepted disposition as trusted", async () => {
    await scenario(async (s) => {
      const stored = JSON.parse(readFileSync(s.ledgerPath, "utf8")) as Record<string, unknown>;
      const entry = stored.entry as Record<string, unknown>;
      entry.phase = "settled";
      entry.disposition = { value: "accepted_for_verification", reason: "legacy", at: new Date(T0).toISOString() };
      const { digest: _digest, ...body } = stored;
      stored.digest = sha256Hex(canonicalJson(body));
      writeFileSync(s.ledgerPath, JSON.stringify(stored));
      const { decision } = await recover(s);
      assert.equal(decision.action, "already_settled");
      assert.equal(decision.suggestedDisposition, null);
      assert.ok(hasReason(decision, /legacy_acceptance_untrusted/));
    });
  });

  it("refuses a caller-supplied acceptance before recording or settling it", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      const { decision, evidence } = await recover(s);
      const before = JSON.stringify(s.ledger.entry);
      assert.throws(() => applyRecoveryDecision(s.ledger, {
        ...decision,
        action: "accept_for_verification",
        suggestedDisposition: "accepted_for_verification"
      }, evidence), /cannot accept worker evidence/);
      assert.equal(JSON.stringify(s.ledger.entry), before);
    });
  });

  it("records an escalation without settling when evidence cannot be trusted", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeCompleteRun(s);
      const { decision, evidence } = await recover(s);
      assert.equal(decision.action, "escalate_human");
      applyRecoveryDecision(s.ledger, decision, evidence);
      assert.notEqual(s.ledger.entry.phase, "settled");
      assert.equal(s.ledger.entry.disposition, null);
      assert.equal(s.ledger.entry.recovery.lastDecision?.action, "escalate_human");
    });
  });

  it("records a rejection without settling, launching or killing anything", async () => {
    await scenario(async (s) => {
      approvedEdit(s.repo);
      writeFileSync(s.repo.at("src/other.js"), "export const other = 9;\n");
      writeCompleteRun(s);
      const { decision, evidence } = await recover(s);
      applyRecoveryDecision(s.ledger, decision, evidence);
      const entry = s.ledger.entry;
      assert.equal(entry.phase, "validated");
      assert.equal(entry.disposition, null);
      assert.equal(entry.validation?.outcome, "failed");
      assert.equal(entry.recovery.lastDecision?.action, "reject_and_discard");
      assert.equal(entry.invocation.count, 1);
    });
  });

  it("does not settle on a wait decision", async () => {
    await scenario(async (s) => {
      s.inspector.processes = [s.launcher, s.actual];
      const { decision, evidence } = await recover(s);
      applyRecoveryDecision(s.ledger, decision, evidence);
      assert.equal(s.ledger.entry.phase, "validated");
      assert.equal(s.ledger.entry.disposition, null);
      assert.equal(s.ledger.entry.recovery.history.length, 1);
    });
  });
});
