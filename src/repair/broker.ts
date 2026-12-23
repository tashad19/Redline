import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { BrokerJournal, type JournalRecord } from "./broker-journal.ts";
import { MAX_PROPOSAL_CONTENT_BYTES, parseProposalFrame, ProposalError } from "./proposal.ts";
import type { ApprovedScope } from "./policy.ts";
import { canonicalJson, compareCodeUnits, sha256Hex } from "./util.ts";
import { inspectFile, replaceFile, type NativeHelper, type ReplaceFault } from "./winnative.ts";

/**
 * The trusted write path. The broker never takes a destination, a baseline or an identity from the worker: the destination is
 * selected from the supervisor's authorization (`scope`), and the baseline hash and file identity come from the supervisor's own
 * snapshot (`baseline`). A proposal only says "replace the content of this authorized file"; additions, deletions, renames and
 * moves cannot be expressed. Every step is journaled before it is acted on.
 *
 * Acceptance is not part of this module. A `verified` replacement means the bytes on disk are the bytes that were authorized,
 * nothing more: it does not say the repair is correct, nor that the worker's evidence is trustworthy.
 */
export type TrustedBaselineFile = { path: string; sha256: string; fileId: string; size: number };

export type BrokerCrashPoint = "after_received" | "after_validated" | "after_staged" | "after_apply_intended" | "after_replace" | "after_applied" | "after_verified";

export type BrokerConfig = {
  repairId: string;
  planDigest: string;
  scope: ApprovedScope;
  authoritativeRoot: string;
  /** Supervisor-captured baseline of exactly the authorized files. */
  baseline: TrustedBaselineFile[];
  journalPath: string;
  /** Supervisor-owned directory for staged content and pre-images. */
  stagingDir: string;
  helper: NativeHelper;
  limits?: Partial<{ maxContentBytes: number; maxFrameRejections: number }>;
  hooks?: { at?: (point: BrokerCrashPoint) => void; replaceFault?: ReplaceFault };
  now?: () => Date;
};

export class BrokerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrokerError";
  }
}

export type ProposalDecision = { proposalId: string; state: "received" | "validated" | "staged" | "apply_intended" | "applied" | "verified" | "rejected" | "rolled_back" | "escalated"; code?: string; reason?: string; duplicate?: boolean };

export type ApplyOutcome = { ok: boolean; applied: string[]; rolledBack: string[]; reasons: string[] };

export type RecoveryAction = "none" | "adopted_applied" | "restored_torn_write" | "rolled_back_partial" | "escalated";
export type ProposalRecovery = { proposalId: string; path: string; lastState: string; fileState: "baseline" | "new" | "other" | "unreadable" | "n/a"; action: RecoveryAction; note: string };
export type BrokerRecovery = {
  status: "no_proposals" | "complete" | "resumable" | "retry_safe" | "rolled_back" | "escalate";
  proposals: ProposalRecovery[];
  reasons: string[];
};

const DEFAULT_MAX_FRAME_REJECTIONS = 32;
const MAX_APPLY_ATTEMPTS = 2;
const TERMINAL = new Set(["rejected", "rolled_back", "escalated"]);

export function changedLineCount(before: string, after: string): number {
  const a = before.split("\n");
  const b = after.split("\n");
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  return a.length - prefix - suffix + (b.length - prefix - suffix);
}

function writeDurable(path: string, data: Uint8Array): void {
  const fd = openSync(path, "wx");
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class RepairBroker {
  readonly config: BrokerConfig;
  readonly journal: BrokerJournal;
  readonly #baseline: Map<string, TrustedBaselineFile>;
  readonly #maxContent: number;

  private constructor(config: BrokerConfig, journal: BrokerJournal) {
    this.config = config;
    this.journal = journal;
    this.#baseline = new Map(config.baseline.map((file) => [file.path, file]));
    this.#maxContent = Math.min(config.limits?.maxContentBytes ?? MAX_PROPOSAL_CONTENT_BYTES, MAX_PROPOSAL_CONTENT_BYTES);
  }

  static #header(config: BrokerConfig): Record<string, unknown> {
    return {
      brokerVersion: 1,
      repairId: config.repairId,
      planDigest: config.planDigest,
      authoritativeRoot: resolve(config.authoritativeRoot),
      scope: config.scope,
      baseline: [...config.baseline].sort((x, y) => x.path.localeCompare(y.path)),
      helperSha256: config.helper.exeSha256
    };
  }

  static #checkConfig(config: BrokerConfig): void {
    const editable = [...config.scope.editable].sort(compareCodeUnits);
    const baselinePaths = config.baseline.map((file) => file.path).sort(compareCodeUnits);
    if (canonicalJson(editable) !== canonicalJson(baselinePaths)) throw new BrokerError("the trusted baseline must cover exactly the authorized files");
    if (!/^[0-9a-f]{64}$/.test(config.planDigest)) throw new BrokerError("the plan digest is invalid");
    for (const file of config.baseline) {
      if (!/^[0-9a-f]{64}$/.test(file.sha256) || !/^[0-9a-f]{48}$/.test(file.fileId)) throw new BrokerError(`the baseline for ${file.path} is malformed`);
    }
    mkdirSync(config.stagingDir, { recursive: true });
  }

  /** Starts the journal for a new repair. It refuses to reuse an existing one. */
  static init(config: BrokerConfig): RepairBroker {
    RepairBroker.#checkConfig(config);
    const journal = BrokerJournal.create(config.journalPath, RepairBroker.#header(config), config.now ? { now: config.now } : {});
    return new RepairBroker(config, journal);
  }

  /** Reopens an existing journal, which must belong to exactly this authorization and baseline. */
  static resume(config: BrokerConfig): RepairBroker {
    RepairBroker.#checkConfig(config);
    const journal = BrokerJournal.open(config.journalPath, config.now ? { now: config.now } : {});
    if (canonicalJson(journal.header) !== canonicalJson(RepairBroker.#header(config))) {
      journal.close();
      throw new BrokerError("the journal does not belong to this repair authorization and baseline");
    }
    return new RepairBroker(config, journal);
  }

  close(): void {
    this.journal.close();
  }

  #crash(point: BrokerCrashPoint): void {
    this.config.hooks?.at?.(point);
  }

  #path(id: string, suffix: string): string {
    return join(this.config.stagingDir, `${id}.${suffix}`);
  }

  #proposalIds(): string[] {
    return [...new Set(this.journal.records.filter((r) => r.proposalId !== null && !r.proposalId.startsWith("frame-")).map((r) => r.proposalId as string))];
  }

  #stateOf(id: string): string {
    return (this.journal.last(id) as JournalRecord).kind;
  }

  #dataOf(id: string, kind: string): Record<string, unknown> | null {
    const found = [...this.journal.forProposal(id)].reverse().find((record) => record.kind === kind);
    return found === undefined ? null : found.data;
  }

  /** True once the repair needs a human: some proposal was rolled back or escalated. The broker then refuses to apply anything. */
  get blocked(): boolean {
    return this.journal.records.some((record) => record.kind === "escalated" || record.kind === "rolled_back");
  }

  #reject(id: string, code: string, reason: string, extra: Record<string, unknown> = {}): ProposalDecision {
    this.journal.append("rejected", id, { code, reason, ...extra });
    return { proposalId: id, state: "rejected", code, reason };
  }

  /** Accepts one worker frame: validates it against the supervisor's authorization and baseline, and stages it. Idempotent. */
  receive(frame: Uint8Array): ProposalDecision {
    const frameSha = sha256Hex(frame instanceof Uint8Array ? frame : new Uint8Array());
    const frameId = `frame-${frameSha.slice(0, 24)}`;
    let proposal;
    try {
      proposal = parseProposalFrame(frame);
    } catch (error) {
      const reason = error instanceof ProposalError ? error.message : "unparseable frame";
      const existing = this.journal.last(frameId);
      if (existing !== null) return { proposalId: frameId, state: "rejected", code: "malformed", reason, duplicate: true };
      const rejections = this.journal.records.filter((record) => record.kind === "rejected" && record.proposalId?.startsWith("frame-") === true).length;
      if (rejections >= (this.config.limits?.maxFrameRejections ?? DEFAULT_MAX_FRAME_REJECTIONS)) return { proposalId: frameId, state: "rejected", code: "malformed_budget_exhausted", reason: "too many malformed frames" };
      return this.#reject(frameId, "malformed", reason, { frameSha256: frameSha, frameBytes: frame.byteLength });
    }

    const contentSha = sha256Hex(proposal.content);
    const authorized = this.#baseline.get(proposal.path);
    const id = sha256Hex(canonicalJson({ repairId: this.config.repairId, planDigest: this.config.planDigest, path: proposal.path, baseline: authorized?.sha256 ?? null, content: contentSha })).slice(0, 32);
    const known = this.journal.last(id);
    const claim = { claimedId: proposal.id, path: proposal.path, claimedBaselineSha256: proposal.baselineSha256, contentSha256: contentSha, bytes: proposal.content.length };
    if (known !== null) {
      // A retry of a frame already seen: report its outcome, or finish the steps an interruption left undone. The content is
      // identical by construction (it is part of the id), so this cannot change what was authorized.
      if (known.kind === "received" && authorized !== undefined) return this.#validateAndStage(id, proposal.path, proposal.content, authorized, claim, "received");
      if (known.kind === "validated" && authorized !== undefined) return this.#validateAndStage(id, proposal.path, proposal.content, authorized, claim, "validated");
      return { proposalId: id, state: known.kind as ProposalDecision["state"], duplicate: true };
    }

    if (this.blocked) return this.#reject(id, "repair_blocked", "an earlier proposal was rolled back or escalated; the repair needs human review", claim);
    if (authorized === undefined) return this.#reject(id, "unauthorized_path", "the path is not exactly one of the authorized files", claim);
    if (proposal.baselineSha256 !== authorized.sha256) return this.#reject(id, "stale_baseline", "the proposal's baseline hash is not the supervisor's baseline", claim);
    if (proposal.content.length > this.#maxContent) return this.#reject(id, "too_large", "the replacement exceeds the content limit", claim);
    if (contentSha === authorized.sha256) return this.#reject(id, "no_change", "the replacement equals the baseline", claim);
    const competing = this.#proposalIds().filter((other) => other !== id && !TERMINAL.has(this.#stateOf(other)) && (this.#dataOf(other, "received") as { path?: string } | null)?.path === proposal.path);
    if (competing.length > 0) return this.#reject(id, "duplicate_path", "another proposal for this path is already in progress", claim);
    const active = this.#proposalIds().filter((other) => !TERMINAL.has(this.#stateOf(other)));
    if (active.length >= this.config.scope.limits.maxChangedFiles) return this.#reject(id, "scope_limit", "the repair already has the maximum number of changed files", claim);

    this.journal.append("received", id, claim);
    this.#crash("after_received");
    return this.#validateAndStage(id, proposal.path, proposal.content, authorized, claim, "received");
  }

  #validateAndStage(id: string, path: string, content: Buffer, authorized: TrustedBaselineFile, claim: Record<string, unknown>, from: "received" | "validated"): ProposalDecision {
    const contentSha = sha256Hex(content);
    if (from === "received") {
      const basePath = this.#path(id, "base");
      rmSync(basePath, { force: true });
      const live = inspectFile(this.config.helper, this.config.authoritativeRoot, path, { maxBytes: 64 * 1024 * 1024, contentOut: basePath });
      if (!live.ok) return this.#reject(id, `native_${live.code}`, live.message, claim);
      if (live.sha256 !== authorized.sha256 || live.fileId !== authorized.fileId || live.links !== 1) {
        return this.#reject(id, "baseline_drift", "the authoritative file no longer matches the supervisor's baseline", { ...claim, observedSha256: live.sha256 });
      }
      const lines = changedLineCount(readFileSync(basePath, "utf8"), content.toString("utf8"));
      if (lines > this.config.scope.limits.maxChangedLines) return this.#reject(id, "too_many_lines", `the replacement changes ${lines} lines, over the ${this.config.scope.limits.maxChangedLines} line limit`, claim);
      this.journal.append("validated", id, { path, baselineSha256: live.sha256, fileId: live.fileId, changedLines: lines });
      this.#crash("after_validated");
    }
    const stagedFile = this.#path(id, "new");
    rmSync(stagedFile, { force: true });
    writeDurable(stagedFile, content);
    if (sha256Hex(readFileSync(stagedFile)) !== contentSha) return this.#reject(id, "staging_failed", "the staged copy does not match", claim);
    this.journal.append("staged", id, { path, stagedFile, stagedSha256: contentSha });
    this.#crash("after_staged");
    return { proposalId: id, state: "staged" };
  }

  /** Applies every staged proposal. If any step fails, replacements already applied are restored from their pre-images. */
  apply(): ApplyOutcome {
    const result: ApplyOutcome = { ok: true, applied: [], rolledBack: [], reasons: [] };
    if (this.blocked) return { ok: false, applied: [], rolledBack: [], reasons: ["the repair is blocked pending human review"] };
    const candidates = this.#proposalIds().filter((id) => ["staged", "apply_intended"].includes(this.#stateOf(id)));
    const pathOfStaged = (id: string): string => String((this.#dataOf(id, "staged") as { path: string }).path);
    const staged = candidates.sort((x, y) => pathOfStaged(x).localeCompare(pathOfStaged(y)));
    for (const id of staged) {
      const stagedData = this.#dataOf(id, "staged") as { path: string; stagedFile: string; stagedSha256: string };
      const baseline = this.#baseline.get(stagedData.path);
      if (baseline === undefined) throw new BrokerError("a staged proposal has no authorized baseline");
      const attempt = this.journal.forProposal(id).filter((record) => record.kind === "apply_intended").length + 1;
      if (attempt > MAX_APPLY_ATTEMPTS) {
        this.journal.append("escalated", id, { reason: "the replacement was interrupted repeatedly" });
        result.ok = false;
        result.reasons.push(`${stagedData.path}: the replacement was interrupted repeatedly`);
        break;
      }
      const preImage = this.#path(id, `pre${attempt}`);
      rmSync(preImage, { force: true });
      this.journal.append("apply_intended", id, { path: stagedData.path, expectedBaselineSha256: baseline.sha256, expectedFileId: baseline.fileId, newSha256: stagedData.stagedSha256, stagedFile: stagedData.stagedFile, preImage, attempt });
      this.#crash("after_apply_intended");
      const outcome = replaceFile(this.config.helper, {
        root: this.config.authoritativeRoot,
        rel: stagedData.path,
        expectSha256: baseline.sha256,
        expectFileId: baseline.fileId,
        contentFile: stagedData.stagedFile,
        preImageOut: preImage,
        expectNewSha256: stagedData.stagedSha256,
        ...(this.config.hooks?.replaceFault ? { fault: this.config.hooks.replaceFault } : {})
      });
      if (!outcome.ok) {
        const after = this.#afterFailedReplace(id, stagedData.path, outcome.code);
        if (after === "applied") {
          // The write finished but its report was lost; the file provably holds the authorized bytes, so this is a success.
          result.reasons.push(`${stagedData.path}: completed before its result was reported (${outcome.code})`);
          result.applied.push(id);
          this.#crash("after_applied");
          continue;
        }
        result.ok = false;
        result.reasons.push(`${stagedData.path}: ${outcome.code} ${outcome.message}`);
        break;
      }
      this.#crash("after_replace");
      this.journal.append("applied", id, { path: stagedData.path, newSha256: outcome.newSha256, fileId: outcome.fileId });
      result.applied.push(id);
      this.#crash("after_applied");
    }
    if (!result.ok) {
      for (const id of result.applied) {
        if (this.#restore(id, "a later proposal in the batch failed")) result.rolledBack.push(id);
      }
      result.applied = result.applied.filter((id) => !result.rolledBack.includes(id));
    }
    return result;
  }

  /**
   * After a failed replace: decide from the actual file whether anything changed, and never leave it unexplained. A definitive
   * refusal from the helper (stale baseline, sharing violation, reparse point ...) is raised before any byte is written, so the
   * file is someone else's business and is left alone. A missing result or an I/O failure is not definitive and is classified.
   */
  #afterFailedReplace(id: string, path: string, code: string): "applied" | "rejected" | "rolled_back" | "escalated" {
    const state = this.#classify(id, path);
    if (state === "new") {
      const data = this.#dataOf(id, "apply_intended") as { newSha256: string };
      this.journal.append("applied", id, { path, newSha256: data.newSha256, recovered: true });
      return "applied";
    }
    const definitive = !["no_result", "internal_error", "io_error"].includes(code);
    if (state === "baseline" || definitive) {
      this.journal.append("rejected", id, { code: `apply_${code}`, reason: "the replacement was refused before any byte was written" });
      return "rejected";
    }
    if (this.#restore(id, `replacement ended in an unknown state (${code})`)) return "rolled_back";
    this.journal.append("escalated", id, { reason: "the file state could not be proven or restored" });
    return "escalated";
  }

  #classify(id: string, path: string): "baseline" | "new" | "other" | "unreadable" {
    const baseline = this.#baseline.get(path) as TrustedBaselineFile;
    const intended = this.#dataOf(id, "apply_intended") as { newSha256?: string } | null;
    const live = inspectFile(this.config.helper, this.config.authoritativeRoot, path, { maxBytes: 64 * 1024 * 1024 });
    if (!live.ok) return "unreadable";
    if (live.fileId !== baseline.fileId) return "other";
    if (live.sha256 === baseline.sha256) return "baseline";
    if (intended?.newSha256 !== undefined && live.sha256 === intended.newSha256) return "new";
    return "other";
  }

  /** Restores a file from its saved pre-image when the file is the same one that was replaced. Returns whether it is now the baseline. */
  #restore(id: string, reason: string): boolean {
    const intended = this.journal.forProposal(id).filter((record) => record.kind === "apply_intended").pop();
    if (intended === undefined) return false;
    const data = intended.data as { path: string; preImage: string; expectedBaselineSha256: string; expectedFileId: string };
    if (!existsSync(data.preImage) || sha256Hex(readFileSync(data.preImage)) !== data.expectedBaselineSha256) return false;
    const restored = replaceFile(this.config.helper, { root: this.config.authoritativeRoot, rel: data.path, expectSha256: null, expectFileId: data.expectedFileId, contentFile: data.preImage, preImageOut: null, expectNewSha256: data.expectedBaselineSha256 });
    if (!restored.ok || restored.newSha256 !== data.expectedBaselineSha256) return false;
    this.journal.append("rolled_back", id, { path: data.path, reason, restoredSha256: restored.newSha256 });
    return true;
  }

  /** Re-reads every applied file through the verified handle chain and records whether it holds exactly the authorized bytes. */
  verify(): { ok: boolean; verified: string[]; reasons: string[] } {
    const verified: string[] = [];
    const reasons: string[] = [];
    for (const id of this.#proposalIds().filter((candidate) => this.#stateOf(candidate) === "applied")) {
      const applied = this.#dataOf(id, "applied") as { path: string; newSha256: string };
      const live = inspectFile(this.config.helper, this.config.authoritativeRoot, applied.path, { maxBytes: 64 * 1024 * 1024 });
      if (live.ok && live.sha256 === applied.newSha256 && live.links === 1) {
        this.journal.append("verified", id, { path: applied.path, sha256: live.sha256, fileId: live.fileId });
        verified.push(id);
        this.#crash("after_verified");
      } else {
        reasons.push(`${applied.path} does not hold the applied content${live.ok ? "" : ` (${live.code})`}`);
        this.journal.append("escalated", id, { reason: "post-apply verification failed", observedSha256: live.ok ? live.sha256 : null });
      }
    }
    return { ok: reasons.length === 0 && verified.length > 0, verified, reasons };
  }

  /**
   * Decides, from the journal and the actual files, what state an interrupted repair is in, repairing only what is provable:
   * an applied-but-unrecorded replacement is adopted, a torn write is restored from its pre-image, and a partially applied
   * batch is rolled back. Anything else that disagrees is escalated. It never applies a proposal.
   */
  recover(): BrokerRecovery {
    const ids = this.#proposalIds();
    if (ids.length === 0) return { status: "no_proposals", proposals: [], reasons: [] };
    const proposals: ProposalRecovery[] = [];
    const reasons: string[] = [];
    const pathOf = (id: string): string => String((this.#dataOf(id, "received") as { path?: string } | null)?.path ?? (this.#dataOf(id, "apply_intended") as { path?: string } | null)?.path ?? "");

    for (const id of ids) {
      const last = this.#stateOf(id);
      const path = pathOf(id);
      const entry: ProposalRecovery = { proposalId: id, path, lastState: last, fileState: "n/a", action: "none", note: "" };
      proposals.push(entry);
      if (!this.#baseline.has(path)) {
        entry.action = "escalated";
        entry.note = "the journal names a path that is not authorized";
        this.journal.append("escalated", id, { reason: entry.note });
        continue;
      }
      let state = this.#classify(id, path);
      entry.fileState = state;
      switch (last) {
        case "received":
        case "validated":
        case "staged":
        case "rejected":
        case "rolled_back":
          if (state !== "baseline") {
            entry.action = "escalated";
            entry.note = `the file changed (${state}) although the journal records no applied replacement`;
            this.journal.append("escalated", id, { reason: entry.note });
          } else entry.note = last === "staged" ? "staged; the file is untouched" : `${last}; the file is untouched`;
          break;
        case "apply_intended":
          if (state === "new") {
            const data = this.#dataOf(id, "apply_intended") as { newSha256: string };
            this.journal.append("applied", id, { path, newSha256: data.newSha256, recovered: true });
            entry.action = "adopted_applied";
            entry.note = "the replacement completed before the journal recorded it";
          } else if (state === "baseline") {
            const attempts = this.journal.forProposal(id).filter((record) => record.kind === "apply_intended").length;
            if (attempts >= MAX_APPLY_ATTEMPTS) {
              entry.action = "escalated";
              entry.note = "the replacement was interrupted repeatedly";
              this.journal.append("escalated", id, { reason: entry.note });
            } else entry.note = "the replacement never wrote; the file is untouched and it may be retried";
          } else if (this.#restore(id, "torn write restored from its pre-image")) {
            entry.action = "restored_torn_write";
            entry.note = "the file held neither baseline nor replacement; it was restored from the saved pre-image";
            state = "baseline";
          } else {
            entry.action = "escalated";
            entry.note = "the file state could not be proven or restored";
            this.journal.append("escalated", id, { reason: entry.note });
          }
          break;
        case "applied":
        case "verified":
          if (state !== "new") {
            entry.action = "escalated";
            entry.note = `the file no longer holds the applied content (${state})`;
            this.journal.append("escalated", id, { reason: entry.note });
          } else entry.note = last === "verified" ? "applied and verified" : "applied; verification is pending";
          break;
        case "escalated":
          entry.action = "escalated";
          entry.note = "previously escalated";
          break;
      }
    }

    const live = ids.filter((id) => !TERMINAL.has(this.#stateOf(id)));
    const appliedLike = live.filter((id) => ["applied", "verified"].includes(this.#stateOf(id)));
    const pending = live.filter((id) => !["applied", "verified"].includes(this.#stateOf(id)));
    const broken = ids.some((id) => ["escalated", "rolled_back"].includes(this.#stateOf(id)));
    if (appliedLike.length > 0 && (pending.length > 0 || broken)) {
      for (const id of appliedLike) {
        const entry = proposals.find((p) => p.proposalId === id) as ProposalRecovery;
        if (this.#restore(id, "the batch is only partially applied")) {
          entry.action = "rolled_back_partial";
          entry.note = "restored because other proposals in the batch are not applied";
        } else {
          entry.action = "escalated";
          entry.note = "partially applied batch could not be restored";
          this.journal.append("escalated", id, { reason: entry.note });
        }
      }
      reasons.push("a partially applied batch was detected");
    }

    for (const entry of proposals) if (entry.action === "escalated") reasons.push(`${entry.path || entry.proposalId}: ${entry.note}`);
    const escalated = proposals.some((p) => p.action === "escalated") || ids.some((id) => this.#stateOf(id) === "escalated");
    const rolled = proposals.some((p) => p.action === "rolled_back_partial" || p.action === "restored_torn_write") || ids.some((id) => this.#stateOf(id) === "rolled_back");
    let status: BrokerRecovery["status"];
    if (escalated) status = "escalate";
    else if (rolled) status = "rolled_back";
    else if (live.length > 0 && live.every((id) => ["verified"].includes(this.#stateOf(id)))) status = "complete";
    else if (live.some((id) => this.#stateOf(id) === "staged")) status = "resumable";
    else if (live.some((id) => this.#stateOf(id) === "apply_intended")) status = "retry_safe";
    else status = live.length === 0 ? "no_proposals" : "complete";
    if (proposals.some((p) => p.action !== "none")) this.journal.append("recovery", null, { status, actions: proposals.filter((p) => p.action !== "none").map((p) => ({ id: p.proposalId, action: p.action })) });
    return { status, proposals, reasons };
  }
}
