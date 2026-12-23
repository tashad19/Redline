import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { RepairBroker, type BrokerConfig, type ProposalDecision, type TrustedBaselineFile } from "./broker.ts";
import { harvestWorkerChanges, type HarvestViolation } from "./harvest.ts";
import type { ApprovedScope } from "./policy.ts";
import { createSourceSnapshot, runWorkerInContainer, type WorkerLayout, type WorkerRun } from "./sandbox.ts";
import { sha256Hex } from "./util.ts";
import type { NativeHelper } from "./winnative.ts";

/**
 * The supervisor's end-to-end path for one repair attempt, independent of which program is the worker:
 *
 *   snapshot (trusted baseline) -> journal the launch intent -> run the worker in the AppContainer + Job Object ->
 *   journal its exit -> harvest its scratch copy after every descendant is gone -> broker receive/validate/stage ->
 *   broker apply -> verify.
 *
 * It never accepts a repair: `accepted` is the literal `false` and the blockers are listed. A repair that this function reports as
 * `applied_and_verified` has only had its authorized bytes placed in the authoritative tree and read back; the independent
 * validation (tests, typecheck, lint, Sonar) and the trust questions in `ACCEPTANCE_BLOCKERS` are still open.
 */
export const ACCEPTANCE_BLOCKERS: readonly string[] = [
  "the worker process is not OS-confined: the installed Tirion cannot run inside the AppContainer (its private state gets user-only DACLs a package SID cannot open), so the container boundary exists and is tested but does not currently host Tirion",
  "provider-request observation exists (the supervisor gateway) and corroborates a real Tirion run against a scripted provider, but it has not been run against the real Copilot service, and without a container nothing at the OS level forces Tirion's traffic through it",
  "other processes of the same Windows user are outside the evidence boundary (no separate service principal on this host)",
  "independent post-repair validation (reproduction, tests, typecheck, lint, Sonar) has not been run by this function"
];

export type BrokeredRepairStatus = "applied_and_verified" | "no_changes" | "worker_failed" | "rejected_violations" | "rejected_proposals" | "apply_failed";

export type BrokeredRepairInput = {
  helper: NativeHelper;
  layout: WorkerLayout;
  /** The authoritative worktree. The worker never receives it. */
  worktree: string;
  repairId: string;
  planDigest: string;
  scope: ApprovedScope;
  journalPath: string;
  worker: { exe: string; args: string[]; env?: Record<string, string>; timeoutMs: number; memoryMb?: number; maxProcesses?: number; cwd?: string };
  /** Test seam, called at named supervisor steps. */
  hooks?: { at?: (point: "after_snapshot" | "after_launch_intent" | "after_worker_exit" | "after_harvest") => void };
};

export type BrokeredRepairResult = {
  status: BrokeredRepairStatus;
  accepted: false;
  acceptanceBlockers: readonly string[];
  journalPath: string;
  run: WorkerRun | null;
  violations: HarvestViolation[];
  decisions: ProposalDecision[];
  reasons: string[];
};

const result = (input: BrokeredRepairInput, status: BrokeredRepairStatus, extra: Partial<BrokeredRepairResult> = {}): BrokeredRepairResult => ({
  status,
  accepted: false,
  acceptanceBlockers: ACCEPTANCE_BLOCKERS,
  journalPath: input.journalPath,
  run: null,
  violations: [],
  decisions: [],
  reasons: [],
  ...extra
});

export async function runBrokeredRepair(input: BrokeredRepairInput): Promise<BrokeredRepairResult> {
  const worktree = realpathSync.native(input.worktree);
  const manifest = createSourceSnapshot(input.helper, input.layout, { worktree, required: input.scope.editable });
  input.hooks?.at?.("after_snapshot");
  const baseline = input.scope.editable.map((path): TrustedBaselineFile => {
    const entry = manifest.files.find((file) => file.path === path);
    if (entry === undefined) throw new Error(`no baseline for ${path}`);
    return { path, sha256: entry.sha256, fileId: entry.fileId, size: entry.size };
  });
  const config: BrokerConfig = {
    repairId: input.repairId,
    planDigest: input.planDigest,
    scope: input.scope,
    authoritativeRoot: worktree,
    baseline,
    journalPath: input.journalPath,
    stagingDir: join(input.layout.supervisorDir, "staging"),
    helper: input.helper
  };
  const broker = RepairBroker.init(config);
  try {
    // The intent is durable before the worker exists. After any crash this record, not memory, says a launch may have happened.
    broker.journal.append("worker_launch_intended", null, {
      containerSid: input.layout.containerSid,
      exe: input.worker.exe,
      argsSha256: sha256Hex(JSON.stringify(input.worker.args)),
      timeoutMs: input.worker.timeoutMs,
      snapshotTreeSha256: manifest.treeSha256,
      snapshotFiles: manifest.files.length,
      excluded: manifest.excluded.length
    });
    input.hooks?.at?.("after_launch_intent");

    let run: WorkerRun;
    try {
      run = await runWorkerInContainer({
        helper: input.helper,
        layout: input.layout,
        attempt: "1",
        exe: input.worker.exe,
        args: input.worker.args,
        timeoutMs: input.worker.timeoutMs,
        ...(input.worker.env ? { env: input.worker.env } : {}),
        ...(input.worker.memoryMb ? { memoryMb: input.worker.memoryMb } : {}),
        ...(input.worker.maxProcesses ? { maxProcesses: input.worker.maxProcesses } : {}),
        ...(input.worker.cwd ? { cwd: input.worker.cwd } : {})
      });
    } catch (error) {
      broker.journal.append("worker_exited", null, { error: (error as Error).message });
      return result(input, "worker_failed", { reasons: [`the worker could not be run: ${(error as Error).message}`] });
    }
    broker.journal.append("worker_exited", null, {
      pid: run.pid,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      orphansTerminated: run.orphansTerminated,
      totalProcesses: run.totalProcesses,
      stdoutSha256: sha256Hex(readFileSync(run.stdoutFile)),
      stderrSha256: sha256Hex(readFileSync(run.stderrFile))
    });
    input.hooks?.at?.("after_worker_exit");
    if (run.timedOut || run.exitCode !== 0) {
      return result(input, "worker_failed", { run, reasons: [run.timedOut ? "the worker hit its deadline and was killed" : `the worker exited with code ${run.exitCode}`] });
    }

    const harvest = harvestWorkerChanges({ helper: input.helper, scratchRoot: input.layout.scratchDir, editable: input.scope.editable, baseline, manifest, workDir: join(input.layout.supervisorDir, "harvest") });
    broker.journal.append("harvested", null, { frames: harvest.frames.length, unchanged: harvest.unchanged, violations: harvest.violations.length });
    input.hooks?.at?.("after_harvest");
    if (harvest.violations.length > 0) {
      for (const violation of harvest.violations.slice(0, 32)) broker.journal.append("worker_violation", null, { ...violation });
      return result(input, "rejected_violations", { run, violations: harvest.violations, reasons: harvest.violations.slice(0, 8).map((v) => `${v.path}: ${v.code}`) });
    }
    if (harvest.frames.length === 0) return result(input, "no_changes", { run, reasons: ["the worker produced no change to any authorized file"] });

    const decisions = harvest.frames.map((frame) => broker.receive(frame));
    if (decisions.some((decision) => decision.state === "rejected")) {
      return result(input, "rejected_proposals", { run, decisions, reasons: decisions.filter((d) => d.state === "rejected").map((d) => `${d.code}: ${d.reason}`) });
    }
    const applied = broker.apply();
    if (!applied.ok) return result(input, "apply_failed", { run, decisions, reasons: applied.reasons });
    const verified = broker.verify();
    if (!verified.ok) return result(input, "apply_failed", { run, decisions, reasons: verified.reasons });
    return result(input, "applied_and_verified", { run, decisions });
  } finally {
    broker.close();
  }
}

/** Reopens an interrupted repair's journal and lets the broker settle what it can prove. It never launches a worker. */
export function recoverBrokeredRepair(config: BrokerConfig): { recovery: ReturnType<RepairBroker["recover"]>; launched: boolean } {
  const broker = RepairBroker.resume(config);
  try {
    const launched = broker.journal.records.some((record) => record.kind === "worker_launch_intended");
    return { recovery: broker.recover(), launched };
  } finally {
    broker.close();
  }
}
