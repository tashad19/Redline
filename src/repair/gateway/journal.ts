import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { acquireLock } from "../../github/lock.ts";
import { canonicalJson, isRecord, sha256Hex } from "../util.ts";

/**
 * The gateway's record of every connection and HTTP exchange it saw. It is an append-only hash chain rewritten atomically after
 * each record, and an exchange's `exchange_started` record is durable BEFORE anything is forwarded upstream.
 *
 * This is independent of Tirion's own output: it is written by the supervisor from what crossed the only network path the
 * worker has. Its integrity is torn-write and accidental-edit detection; against another process of the same Windows user it
 * proves nothing (an unkeyed chain can be recomputed), and that limitation is stated wherever the journal is relied on.
 */
export type GatewayRecordKind =
  | "init"
  | "connect_allowed"
  | "connect_denied"
  | "route_denied"
  | "device_flow"
  | "token_issued"
  | "exchange_started"
  | "exchange_completed"
  | "violation"
  | "closed";

export type GatewayRecord = { seq: number; at: string; prev: string; kind: GatewayRecordKind; data: Record<string, unknown>; hash: string };

export class GatewayJournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayJournalError";
  }
}

const FORMAT = "redline-gateway-journal";
const GENESIS = "0".repeat(64);
export const MAX_GATEWAY_RECORDS = 4096;
const KINDS: readonly GatewayRecordKind[] = ["init", "connect_allowed", "connect_denied", "route_denied", "device_flow", "token_issued", "exchange_started", "exchange_completed", "violation", "closed"];
const hashOf = (record: Omit<GatewayRecord, "hash">): string => sha256Hex(canonicalJson(record));

export type GatewayJournalInspection =
  | { status: "ok"; header: Record<string, unknown>; records: GatewayRecord[]; strayTemp: boolean }
  | { status: "missing"; strayTemp: boolean }
  | { status: "corrupt"; reason: string; strayTemp: boolean };

export function inspectGatewayJournal(path: string): GatewayJournalInspection {
  const strayTemp = existsSync(`${path}.tmp`);
  if (!existsSync(path)) return { status: "missing", strayTemp };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { status: "corrupt", reason: "journal is not valid JSON", strayTemp };
  }
  if (!isRecord(parsed) || parsed.format !== FORMAT || parsed.version !== 1 || !Array.isArray(parsed.records) || !isRecord(parsed.header)) {
    return { status: "corrupt", reason: "not a Redline gateway journal", strayTemp };
  }
  if (parsed.records.length === 0 || parsed.records.length > MAX_GATEWAY_RECORDS) return { status: "corrupt", reason: "invalid record count", strayTemp };
  let prev = GENESIS;
  const records: GatewayRecord[] = [];
  for (let index = 0; index < parsed.records.length; index += 1) {
    const raw: unknown = parsed.records[index];
    if (!isRecord(raw) || typeof raw.hash !== "string" || typeof raw.prev !== "string" || typeof raw.at !== "string" || !isRecord(raw.data)) return { status: "corrupt", reason: `record ${index} is malformed`, strayTemp };
    if (typeof raw.kind !== "string" || !KINDS.includes(raw.kind as GatewayRecordKind)) return { status: "corrupt", reason: `record ${index} has an unknown kind`, strayTemp };
    if (raw.seq !== index) return { status: "corrupt", reason: `record ${index} is out of sequence`, strayTemp };
    if (raw.prev !== prev) return { status: "corrupt", reason: `record ${index} does not chain to its predecessor`, strayTemp };
    const { hash, ...rest } = raw as unknown as GatewayRecord;
    if (hashOf(rest) !== hash) return { status: "corrupt", reason: `record ${index} hash mismatch (torn or edited)`, strayTemp };
    if ((index === 0) !== (raw.kind === "init")) return { status: "corrupt", reason: "the init record must be first and only first", strayTemp };
    records.push(raw as unknown as GatewayRecord);
    prev = hash;
  }
  return { status: "ok", header: parsed.header, records, strayTemp };
}

export class GatewayJournal {
  readonly path: string;
  #records: GatewayRecord[] = [];
  readonly #header: Record<string, unknown>;
  readonly #release: () => void;
  readonly #now: () => Date;

  private constructor(path: string, header: Record<string, unknown>, release: () => void, now: () => Date) {
    this.path = path;
    this.#header = header;
    this.#release = release;
    this.#now = now;
  }

  static create(path: string, header: Record<string, unknown>, options: { now?: () => Date } = {}): GatewayJournal {
    mkdirSync(dirname(path), { recursive: true });
    const release = acquireLock(`${path}.lock`);
    try {
      if (existsSync(path) || existsSync(`${path}.tmp`)) throw new GatewayJournalError(`a gateway journal already exists at ${path}`);
      const journal = new GatewayJournal(path, header, release, options.now ?? (() => new Date()));
      journal.append("init", { ...header });
      return journal;
    } catch (error) {
      release();
      throw error;
    }
  }

  get records(): readonly GatewayRecord[] {
    return this.#records;
  }

  close(): void {
    this.#release();
  }

  append(kind: GatewayRecordKind, data: Record<string, unknown>): GatewayRecord {
    if (this.#records.length >= MAX_GATEWAY_RECORDS) throw new GatewayJournalError("the gateway journal is full");
    const prev = this.#records.length === 0 ? GENESIS : (this.#records[this.#records.length - 1] as GatewayRecord).hash;
    const body: Omit<GatewayRecord, "hash"> = { seq: this.#records.length, at: this.#now().toISOString(), prev, kind, data };
    const record: GatewayRecord = { ...body, hash: hashOf(body) };
    const next = [...this.#records, record];
    const temp = `${this.path}.tmp`;
    const fd = openSync(temp, "w");
    try {
      writeSync(fd, JSON.stringify({ format: FORMAT, version: 1, header: this.#header, records: next }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.path);
    this.#records = next;
    return record;
  }

  /** Removes a leftover temp file after a crash; the published file is already complete and chained. */
  static discardStrayTemp(path: string): void {
    rmSync(`${path}.tmp`, { force: true });
  }
}
