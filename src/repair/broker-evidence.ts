import { inspectJournal, type JournalRecord } from "./broker-journal.ts";

/**
 * A read-only assessment of a broker journal for recovery. It touches no file and applies nothing: a repair that is still
 * unresolved here must be resolved by the broker's own recovery (which inspects the real files), not by this summary.
 */
export type BrokerEvidence =
  | { state: "absent" }
  | { state: "corrupt"; reason: string }
  | {
      state: "ok";
      strayTemp: boolean;
      launched: boolean;
      exited: boolean;
      violations: number;
      escalated: boolean;
      rolledBack: boolean;
      /** Proposals that reached apply_intended or applied but were never verified. */
      unresolved: string[];
      verified: string[];
      rejected: string[];
    };

const lastKinds = (records: readonly JournalRecord[]): Map<string, string> => {
  const last = new Map<string, string>();
  for (const record of records) if (record.proposalId !== null) last.set(record.proposalId, record.kind);
  return last;
};

export function assessBrokerJournal(path: string | null | undefined): BrokerEvidence {
  if (path === null || path === undefined) return { state: "absent" };
  const inspection = inspectJournal(path);
  if (inspection.status === "missing") return { state: "absent" };
  if (inspection.status === "corrupt") return { state: "corrupt", reason: inspection.reason };
  const last = lastKinds(inspection.records);
  const kinds = inspection.records.map((record) => record.kind);
  const unresolved: string[] = [];
  const verified: string[] = [];
  const rejected: string[] = [];
  for (const [id, kind] of last) {
    if (kind === "apply_intended" || kind === "applied") unresolved.push(id);
    else if (kind === "verified") verified.push(id);
    else if (kind === "rejected") rejected.push(id);
  }
  return {
    state: "ok",
    strayTemp: inspection.strayTemp,
    launched: kinds.includes("worker_launch_intended"),
    exited: kinds.includes("worker_exited"),
    violations: kinds.filter((kind) => kind === "worker_violation").length,
    escalated: kinds.includes("escalated"),
    rolledBack: kinds.includes("rolled_back"),
    unresolved,
    verified,
    rejected
  };
}

/** What recovery must conclude from the broker journal. `fatal` means the repair cannot be interpreted and must go to a human. */
export function brokerFindings(evidence: BrokerEvidence | undefined): { fatal: boolean; reasons: string[] } {
  if (evidence === undefined || evidence.state === "absent") return { fatal: false, reasons: [] };
  if (evidence.state === "corrupt") return { fatal: true, reasons: [`broker_journal_corrupt: ${evidence.reason}`] };
  const reasons: string[] = [];
  let fatal = false;
  if (evidence.strayTemp) reasons.push("broker_journal_write_interrupted: a leftover temporary journal shows a transition did not finish");
  if (evidence.launched && !evidence.exited) {
    reasons.push("broker_worker_exit_unrecorded: a worker launch was journaled but its exit never was; the worker may have been running when the supervisor stopped");
    fatal = true;
  }
  if (evidence.escalated || evidence.rolledBack) {
    reasons.push(`broker_needs_human: the broker ${evidence.escalated ? "escalated" : "rolled back"} a proposal`);
    fatal = true;
  }
  if (evidence.unresolved.length > 0) {
    reasons.push(`broker_apply_unresolved: ${evidence.unresolved.length} proposal(s) were applied or intended but never verified; run the broker's recovery, which inspects the real files`);
    fatal = true;
  }
  if (evidence.violations > 0) reasons.push(`broker_worker_violations: the worker left ${evidence.violations} out-of-scope change(s) and its run was voided`);
  if (!fatal && evidence.verified.length > 0) reasons.push(`broker_journal_consistent: ${evidence.verified.length} replacement(s) were applied and read back; this is not an acceptance`);
  return { fatal, reasons };
}
