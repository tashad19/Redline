import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { acquireLock } from "../github/lock.ts";
import { canonicalJson, isRecord, sha256Hex } from "./util.ts";

/**
 * The broker's durable record. It is an append-only, hash-chained file that is rewritten atomically (temp file, fsync, rename)
 * after EVERY transition, and an intent is always recorded before the action it describes. A crash therefore leaves either the
 * previous complete journal or the next one, and recovery compares the journal with the actual files.
 *
 * Integrity here means torn-write and accidental-edit detection. The chain is unkeyed: against another process of the same
 * Windows user it proves nothing. The worker is kept away from the file by the supervisor directory's DACL, not by this format.
 */
export type BrokerState = "received" | "validated" | "staged" | "apply_intended" | "applied" | "verified" | "rejected" | "rolled_back" | "escalated";
/** Supervisor-written lifecycle events, kept in the same host-side journal so worker and broker activity share one ordered record. */
export type SupervisorEvent = "worker_launch_intended" | "worker_exited" | "harvested" | "worker_violation";
export type JournalKind = "init" | BrokerState | SupervisorEvent | "recovery";

export type JournalRecord = {
  seq: number;
  at: string;
  prev: string;
  kind: JournalKind;
  proposalId: string | null;
  data: Record<string, unknown>;
  hash: string;
};

export class JournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JournalError";
  }
}

const FORMAT = "redline-broker-journal";
const GENESIS = "0".repeat(64);
export const MAX_JOURNAL_RECORDS = 512;
const KINDS: readonly JournalKind[] = ["init", "received", "validated", "staged", "apply_intended", "applied", "verified", "rejected", "rolled_back", "escalated", "worker_launch_intended", "worker_exited", "harvested", "worker_violation", "recovery"];

const hashOf = (record: Omit<JournalRecord, "hash">): string => sha256Hex(canonicalJson(record));

export type JournalInspection =
  | { status: "ok"; header: Record<string, unknown>; records: JournalRecord[]; strayTemp: boolean }
  | { status: "missing"; strayTemp: boolean }
  | { status: "corrupt"; reason: string; strayTemp: boolean };

export function inspectJournal(path: string): JournalInspection {
  const strayTemp = existsSync(`${path}.tmp`);
  if (!existsSync(path)) return { status: "missing", strayTemp };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { status: "corrupt", reason: "journal is not valid JSON", strayTemp };
  }
  if (!isRecord(parsed) || parsed.format !== FORMAT || parsed.version !== 1 || !Array.isArray(parsed.records) || !isRecord(parsed.header)) {
    return { status: "corrupt", reason: "not a Redline broker journal", strayTemp };
  }
  if (parsed.records.length === 0 || parsed.records.length > MAX_JOURNAL_RECORDS) return { status: "corrupt", reason: "journal has an invalid record count", strayTemp };
  let prev = GENESIS;
  const records: JournalRecord[] = [];
  for (let index = 0; index < parsed.records.length; index += 1) {
    const raw: unknown = parsed.records[index];
    if (!isRecord(raw) || typeof raw.hash !== "string" || typeof raw.prev !== "string" || typeof raw.at !== "string" || !isRecord(raw.data)) {
      return { status: "corrupt", reason: `record ${index} is malformed`, strayTemp };
    }
    const kind = raw.kind;
    if (typeof kind !== "string" || !KINDS.includes(kind as JournalKind)) return { status: "corrupt", reason: `record ${index} has an unknown kind`, strayTemp };
    if (raw.seq !== index) return { status: "corrupt", reason: `record ${index} is out of sequence`, strayTemp };
    if (raw.proposalId !== null && typeof raw.proposalId !== "string") return { status: "corrupt", reason: `record ${index} has an invalid proposal id`, strayTemp };
    if (raw.prev !== prev) return { status: "corrupt", reason: `record ${index} does not chain to its predecessor`, strayTemp };
    const { hash, ...rest } = raw as unknown as JournalRecord;
    if (hashOf(rest) !== hash) return { status: "corrupt", reason: `record ${index} hash mismatch (torn or edited)`, strayTemp };
    if (index === 0 && kind !== "init") return { status: "corrupt", reason: "the first record is not the init record", strayTemp };
    if (index > 0 && kind === "init") return { status: "corrupt", reason: "a second init record is present", strayTemp };
    records.push(raw as unknown as JournalRecord);
    prev = hash;
  }
  return { status: "ok", header: parsed.header, records, strayTemp };
}

export class BrokerJournal {
  readonly path: string;
  #records: JournalRecord[];
  readonly #header: Record<string, unknown>;
  readonly #release: () => void;
  readonly #now: () => Date;
  /** Test seam: called after the temp file is complete and durable, and before the rename that publishes it. */
  beforePublish: (() => void) | null = null;

  private constructor(path: string, header: Record<string, unknown>, records: JournalRecord[], release: () => void, now: () => Date) {
    this.path = path;
    this.#header = header;
    this.#records = records;
    this.#release = release;
    this.#now = now;
  }

  static create(path: string, header: Record<string, unknown>, options: { now?: () => Date } = {}): BrokerJournal {
    mkdirSync(dirname(path), { recursive: true });
    const release = acquireLock(`${path}.lock`);
    try {
      if (existsSync(path) || existsSync(`${path}.tmp`)) throw new JournalError(`a broker journal already exists at ${path}`);
      const journal = new BrokerJournal(path, header, [], release, options.now ?? (() => new Date()));
      journal.append("init", null, { ...header });
      return journal;
    } catch (error) {
      release();
      throw error;
    }
  }

  static open(path: string, options: { now?: () => Date } = {}): BrokerJournal {
    const release = acquireLock(`${path}.lock`);
    try {
      const inspection = inspectJournal(path);
      if (inspection.status === "missing") throw new JournalError(`no broker journal at ${path}`);
      if (inspection.status === "corrupt") throw new JournalError(`${path}: ${inspection.reason}`);
      // The published file is complete and chained, so an unpublished temp file is only an interrupted next step.
      if (inspection.strayTemp) rmSync(`${path}.tmp`, { force: true });
      return new BrokerJournal(path, inspection.header, inspection.records, release, options.now ?? (() => new Date()));
    } catch (error) {
      release();
      throw error;
    }
  }

  get header(): Readonly<Record<string, unknown>> {
    return this.#header;
  }

  get records(): readonly JournalRecord[] {
    return this.#records;
  }

  close(): void {
    this.#release();
  }

  append(kind: JournalKind, proposalId: string | null, data: Record<string, unknown>): JournalRecord {
    if (this.#records.length >= MAX_JOURNAL_RECORDS) throw new JournalError("the journal is full");
    const prev = this.#records.length === 0 ? GENESIS : (this.#records[this.#records.length - 1] as JournalRecord).hash;
    const body: Omit<JournalRecord, "hash"> = { seq: this.#records.length, at: this.#now().toISOString(), prev, kind, proposalId, data };
    const record: JournalRecord = { ...body, hash: hashOf(body) };
    const next = [...this.#records, record];
    const temp = `${this.path}.tmp`;
    const fd = openSync(temp, "w");
    try {
      writeSync(fd, JSON.stringify({ format: FORMAT, version: 1, header: this.#header, records: next }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.beforePublish?.();
    renameSync(temp, this.path);
    this.#records = next;
    return record;
  }

  /** The most recent record for a proposal, or null. */
  last(proposalId: string): JournalRecord | null {
    for (let index = this.#records.length - 1; index >= 0; index -= 1) {
      if ((this.#records[index] as JournalRecord).proposalId === proposalId) return this.#records[index] as JournalRecord;
    }
    return null;
  }

  forProposal(proposalId: string): JournalRecord[] {
    return this.#records.filter((record) => record.proposalId === proposalId);
  }
}
