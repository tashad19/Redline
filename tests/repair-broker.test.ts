import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { BrokerError, RepairBroker, type BrokerConfig, type BrokerCrashPoint, type TrustedBaselineFile } from "../src/repair/broker.ts";
import { inspectJournal, JournalError } from "../src/repair/broker-journal.ts";
import { authorizeScope, type ApprovedScope, type ScopeLimits } from "../src/repair/policy.ts";
import { encodeProposalFrame } from "../src/repair/proposal.ts";
import { sha256Hex } from "../src/repair/util.ts";
import { ensureNativeHelper, inspectFile, type NativeHelper, type ReplaceFault } from "../src/repair/winnative.ts";

// These tests run the real broker against the real Windows file system through the real native helper. A "rejection" test proves
// the broker refuses and that the target is unchanged. The crash tests kill an actual process (SIGKILL) at a chosen point and
// recover in a new one. None of this proves protection against another process of the same user that edits the journal.
const windows = process.platform === "win32";
const root = windows ? mkdtempSync(join(tmpdir(), "redline-broker-")) : "";
let helper: NativeHelper;
before(() => {
  if (windows) helper = ensureNativeHelper();
});
after(() => {
  if (windows) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const SOURCE = "export function eta(day: number): number {\n  return day + 1;\n}\n";
const FIXED = "export function eta(day: number): number {\n  return day + 2;\n}\n";
const PLAN = sha256Hex("verified plan");
let counter = 0;

type Rig = {
  dir: string;
  auth: string;
  baseline: TrustedBaselineFile[];
  scope: ApprovedScope;
  config: BrokerConfig;
  at(rel: string): string;
};

function rig(options: { files?: Record<string, string>; editable?: string[]; limits?: Partial<ScopeLimits>; planDigest?: string } = {}): Rig {
  const dir = join(root, `t${(counter += 1)}`);
  const auth = join(dir, "authoritative");
  const files = options.files ?? { "src/eta.ts": SOURCE, "src/other.ts": "export const other = 1;\n", "tests/eta.test.ts": "// test\n" };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(auth, ...rel.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(auth, ...rel.split("/")), content);
  }
  const scope = authorizeScope(options.editable ?? ["src/eta.ts"], options.limits);
  const baseline = scope.editable.map((path): TrustedBaselineFile => {
    const read = inspectFile(helper, auth, path, { maxBytes: 1024 * 1024 });
    assert.ok(read.ok);
    return read.ok ? { path, sha256: read.sha256, fileId: read.fileId, size: read.size } : (undefined as never);
  });
  const config: BrokerConfig = { repairId: `repair-${counter}`, planDigest: options.planDigest ?? PLAN, scope, authoritativeRoot: auth, baseline, journalPath: join(dir, "sup", "broker.journal.json"), stagingDir: join(dir, "sup", "staging"), helper };
  return { dir, auth, baseline, scope, config, at: (rel) => join(auth, ...rel.split("/")) };
}

const baselineOf = (r: Rig, path = "src/eta.ts"): TrustedBaselineFile => r.baseline.find((file) => file.path === path) as TrustedBaselineFile;
const frame = (r: Rig, path: string, content: string, overrides: { baselineSha256?: string; id?: string } = {}): Buffer =>
  encodeProposalFrame({ id: overrides.id ?? "1".repeat(32), path, baselineSha256: overrides.baselineSha256 ?? baselineOf(r, path)?.sha256 ?? sha256Hex(SOURCE), content: Buffer.from(content) });
const text = (r: Rig, rel = "src/eta.ts"): string => readFileSync(r.at(rel), "utf8");
const kinds = (broker: RepairBroker, id: string): string[] => broker.journal.forProposal(id).map((record) => record.kind);
const using = <T>(r: Rig, body: (broker: RepairBroker) => T): T => {
  const broker = RepairBroker.init(r.config);
  try {
    return body(broker);
  } finally {
    broker.close();
  }
};
const holdOpen = (path: string) => spawn(process.execPath, ["-e", `const fs=require('fs');fs.openSync(${JSON.stringify(path)},'r+');process.stdout.write('held\\n');setInterval(()=>{},1000);`], { stdio: ["ignore", "pipe", "ignore"] });

describe("broker: authorized replacement (real NTFS, real helper)", { skip: !windows }, () => {
  it("receives, stages, applies and verifies one authorized replacement, journaling every transition", () => {
    const r = rig();
    using(r, (broker) => {
      const decision = broker.receive(frame(r, "src/eta.ts", FIXED));
      assert.equal(decision.state, "staged");
      assert.equal(text(r), SOURCE, "nothing is written before apply");
      const applied = broker.apply();
      assert.deepEqual([applied.ok, applied.applied.length], [true, 1]);
      assert.equal(text(r), FIXED);
      assert.equal(broker.verify().ok, true);
      assert.deepEqual(kinds(broker, decision.proposalId), ["received", "validated", "staged", "apply_intended", "applied", "verified"]);
      assert.equal(readFileSync(join(r.config.stagingDir, `${decision.proposalId}.pre1`), "utf8"), SOURCE, "the exact pre-image is kept");
      assert.equal(inspectJournal(r.config.journalPath).status, "ok");
    });
  });

  it("is idempotent: a repeated frame reports its outcome and is never applied twice", () => {
    const r = rig();
    using(r, (broker) => {
      const first = broker.receive(frame(r, "src/eta.ts", FIXED));
      const again = broker.receive(frame(r, "src/eta.ts", FIXED, { id: "2".repeat(32) }));
      assert.equal(again.proposalId, first.proposalId);
      assert.equal(again.duplicate, true);
      broker.apply();
      broker.verify();
      assert.equal(broker.receive(frame(r, "src/eta.ts", FIXED)).state, "verified");
      assert.deepEqual(broker.apply().applied, []);
      assert.equal(broker.journal.records.filter((record) => record.kind === "applied").length, 1);
    });
  });

  it("derives the destination only from the supervisor's authorization, whatever the worker claims", () => {
    const r = rig();
    using(r, (broker) => {
      const decision = broker.receive(encodeProposalFrame({ id: "9".repeat(32), path: "src/eta.ts", baselineSha256: baselineOf(r).sha256, content: Buffer.from(FIXED) }));
      assert.equal(decision.state, "staged");
      broker.apply();
      assert.equal(text(r), FIXED);
      assert.equal(text(r, "src/other.ts"), "export const other = 1;\n");
    });
  });
});

describe("broker: rejected proposals change nothing (real NTFS)", { skip: !windows }, () => {
  const cases: [string, (r: Rig) => Buffer, string][] = [
    ["an unauthorized file", (r) => frame(r, "src/other.ts", "export const other = 2;\n", { baselineSha256: sha256Hex("export const other = 1;\n") }), "unauthorized_path"],
    ["a case variant of the authorized path", (r) => frame(r, "src/ETA.ts", FIXED), "unauthorized_path"],
    ["an addition", (r) => frame(r, "src/new.ts", "export const n = 1;\n", { baselineSha256: sha256Hex("") }), "unauthorized_path"],
    ["a test file", (r) => frame(r, "tests/eta.test.ts", "// weakened\n", { baselineSha256: sha256Hex("// test\n") }), "malformed"],
    ["traversal", (r) => frame(r, "../outside.ts", FIXED), "malformed"],
    ["an absolute path", (r) => frame(r, "C:/Windows/x.ts", FIXED), "malformed"],
    ["a UNC path", (r) => frame(r, "//server/share/x.ts", FIXED), "malformed"],
    ["an alternate data stream path", (r) => frame(r, "src/eta.ts:stream", FIXED), "malformed"],
    ["a device name", (r) => frame(r, "src/NUL.ts", FIXED), "malformed"],
    ["a backslash path", (r) => frame(r, "src\\eta.ts", FIXED), "malformed"],
    ["a stale baseline claim", (r) => frame(r, "src/eta.ts", FIXED, { baselineSha256: sha256Hex("old") }), "stale_baseline"],
    ["an identical replacement", (r) => frame(r, "src/eta.ts", SOURCE), "no_change"],
    ["a replacement that changes too many lines", (r) => frame(r, "src/eta.ts", `${SOURCE}${"x\n".repeat(60)}`), "too_many_lines"],
    ["an oversized replacement", (r) => frame(r, "src/eta.ts", `${SOURCE}${"//".repeat(600_000)}`), "malformed"],
    ["binary content", (r) => frame(r, "src/eta.ts", `${SOURCE}\u0000`), "malformed"],
    ["a non-canonical frame", () => Buffer.from(JSON.stringify({ version: 1, path: "src/eta.ts", extra: true })), "malformed"],
    ["not JSON", () => Buffer.from("{"), "malformed"]
  ];
  for (const [name, build, code] of cases) {
    it(`rejects ${name}`, () => {
      const r = rig();
      using(r, (broker) => {
        const decision = broker.receive(build(r));
        assert.equal(decision.state, "rejected", JSON.stringify(decision));
        assert.equal(decision.code, code);
        assert.equal(broker.apply().applied.length, 0);
        assert.equal(text(r), SOURCE);
        assert.equal(text(r, "src/other.ts"), "export const other = 1;\n");
      });
    });
  }

  it("bounds the journal against a flood of malformed frames", () => {
    const r = rig();
    using(r, (broker) => {
      let exhausted = 0;
      for (let i = 0; i < 80; i += 1) if (broker.receive(Buffer.from(`not json ${i}`)).code === "malformed_budget_exhausted") exhausted += 1;
      assert.ok(exhausted > 0);
      assert.ok(broker.journal.records.length < 40);
    });
  });

  it("allows only one proposal per file and rejects a second, different one", () => {
    const r = rig();
    using(r, (broker) => {
      assert.equal(broker.receive(frame(r, "src/eta.ts", FIXED)).state, "staged");
      const second = broker.receive(frame(r, "src/eta.ts", FIXED.replace("+ 2", "+ 3")));
      assert.equal(second.state, "rejected");
      assert.ok(["duplicate_path", "scope_limit"].includes(second.code as string));
      broker.apply();
      assert.equal(text(r), FIXED);
    });
  });
});

describe("broker: a live authoritative file that cannot be trusted (real NTFS)", { skip: !windows }, () => {
  it("rejects a file edited after the baseline was captured, and keeps the user's edit", () => {
    const r = rig();
    writeFileSync(r.at("src/eta.ts"), `${SOURCE}// a developer edited this\n`);
    using(r, (broker) => {
      assert.equal(broker.receive(frame(r, "src/eta.ts", FIXED)).code, "baseline_drift");
      assert.equal(text(r), `${SOURCE}// a developer edited this\n`);
    });
  });

  const mutations: [string, (r: Rig) => void, string][] = [
    ["an alternate data stream", (r) => writeFileSync(`${r.at("src/eta.ts")}:hidden`, "x"), "native_alternate_streams"],
    ["a second hard link", (r) => linkSync(r.at("src/eta.ts"), r.at("src/alias.ts")), "native_hard_links"],
    ["a junction in place of the directory", (r) => {
      const decoy = join(r.dir, "decoy");
      mkdirSync(decoy, { recursive: true });
      writeFileSync(join(decoy, "eta.ts"), SOURCE);
      rmSync(join(r.auth, "src"), { recursive: true });
      symlinkSync(decoy, join(r.auth, "src"), "junction");
    }, "native_reparse_point"]
  ];
  for (const [name, mutate, expected] of mutations) {
    it(`rejects ${name} and writes nothing`, () => {
      const r = rig();
      mutate(r);
      using(r, (broker) => {
        const decision = broker.receive(frame(r, "src/eta.ts", FIXED));
        assert.equal(decision.state, "rejected");
        assert.equal(decision.code, expected);
        assert.equal(broker.apply().applied.length, 0);
      });
      const target = name.includes("junction") ? join(r.dir, "decoy", "eta.ts") : r.at("src/eta.ts");
      assert.equal(readFileSync(target, "utf8"), SOURCE);
    });
  }

  it("does not overwrite a file that a developer changes between staging and apply", () => {
    const r = rig();
    using(r, (broker) => {
      assert.equal(broker.receive(frame(r, "src/eta.ts", FIXED)).state, "staged");
      appendFileSync(r.at("src/eta.ts"), "// concurrent edit\n");
      assert.equal(broker.apply().ok, false);
      assert.equal(text(r), `${SOURCE}// concurrent edit\n`, "the concurrent edit survives");
      assert.ok(broker.journal.records.some((record) => record.kind === "rejected" && String(record.data.code).startsWith("apply_")));
    });
  });

  it("refuses to apply staged content that was altered after it was authorized", () => {
    const r = rig();
    using(r, (broker) => {
      const decision = broker.receive(frame(r, "src/eta.ts", FIXED));
      writeFileSync(join(r.config.stagingDir, `${decision.proposalId}.new`), "export const injected = true;\n");
      const applied = broker.apply();
      assert.equal(applied.ok, false);
      assert.equal(text(r), SOURCE);
      assert.ok(applied.reasons.join(" ").includes("content_mismatch"));
    });
  });

  it("is refused while another process holds the file open for writing", async () => {
    const r = rig();
    const broker = RepairBroker.init(r.config);
    const holder = holdOpen(r.at("src/eta.ts"));
    try {
      await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
      broker.receive(frame(r, "src/eta.ts", FIXED));
      assert.equal(broker.apply().ok, false);
      assert.equal(text(r), SOURCE);
    } finally {
      holder.kill();
      broker.close();
    }
  });
});

describe("broker: partial application and interrupted writes (real helper process kills)", { skip: !windows }, () => {
  const faulty = (fault: ReplaceFault) => {
    const r = rig();
    return { r, broker: RepairBroker.init({ ...r.config, hooks: { replaceFault: fault } }) };
  };

  it("a helper killed before it wrote leaves the file untouched", () => {
    const { r, broker } = faulty("after_verify");
    try {
      broker.receive(frame(r, "src/eta.ts", FIXED));
      assert.equal(broker.apply().ok, false);
      assert.equal(text(r), SOURCE);
    } finally {
      broker.close();
    }
  });

  it("a helper killed mid-write is restored from the pre-image, journaled, and the repair is blocked", () => {
    const { r, broker } = faulty("mid_write");
    try {
      const id = broker.receive(frame(r, "src/eta.ts", `${FIXED}${"// padding to make a torn write observable\n".repeat(4)}`)).proposalId;
      assert.equal(broker.apply().ok, false);
      assert.equal(text(r), SOURCE, "the torn file is restored to its exact baseline");
      assert.ok(kinds(broker, id).includes("rolled_back"));
      assert.equal(broker.blocked, true);
      assert.equal(broker.receive(frame(r, "src/eta.ts", FIXED.replace("+ 2", "+ 5"))).code, "repair_blocked");
    } finally {
      broker.close();
    }
  });

  it("a helper killed after the write is adopted as applied only because the file provably holds the authorized bytes", () => {
    const { r, broker } = faulty("after_write");
    try {
      const id = broker.receive(frame(r, "src/eta.ts", FIXED)).proposalId;
      broker.apply();
      assert.equal(text(r), FIXED);
      assert.equal(broker.journal.last(id)?.kind, "applied");
      assert.equal(broker.journal.last(id)?.data.recovered, true);
    } finally {
      broker.close();
    }
  });

  const twoFiles = (): Rig => rig({ files: { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" }, editable: ["src/a.ts", "src/b.ts"], limits: { maxChangedFiles: 2 } });

  it("rolls back an already-applied file when a later file in the same batch cannot be written", async () => {
    const r = twoFiles();
    const broker = RepairBroker.init(r.config);
    const holder = holdOpen(r.at("src/b.ts"));
    try {
      await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
      broker.receive(frame(r, "src/a.ts", "export const a = 2;\n"));
      broker.receive(frame(r, "src/b.ts", "export const b = 2;\n"));
      const outcome = broker.apply();
      assert.equal(outcome.ok, false);
      assert.equal(text(r, "src/a.ts"), "export const a = 1;\n", "the applied file was restored");
      assert.equal(text(r, "src/b.ts"), "export const b = 1;\n");
      assert.equal(outcome.rolledBack.length, 1);
      assert.equal(broker.blocked, true);
    } finally {
      holder.kill();
      broker.close();
    }
  });

  it("recovery detects a partially applied batch after the fact and restores the applied member", () => {
    const r = twoFiles();
    const broker = RepairBroker.init(r.config);
    try {
      broker.receive(frame(r, "src/a.ts", "export const a = 2;\n"));
      broker.receive(frame(r, "src/b.ts", "export const b = 2;\n"));
      const id = broker.journal.records.find((record) => record.kind === "staged" && record.data.path === "src/a.ts")?.proposalId as string;
      const staged = broker.journal.last(id)?.data as { stagedFile: string; stagedSha256: string };
      const base = baselineOf(r, "src/a.ts");
      const preImage = join(r.config.stagingDir, `${id}.pre1`);
      broker.journal.append("apply_intended", id, { path: "src/a.ts", expectedBaselineSha256: base.sha256, expectedFileId: base.fileId, newSha256: staged.stagedSha256, stagedFile: staged.stagedFile, preImage, attempt: 1 });
      const out = spawnSync(helper.exe, ["replace", r.auth, "src/a.ts", base.sha256, base.fileId, staged.stagedFile, preImage, staged.stagedSha256], { encoding: "utf8" });
      assert.match(out.stdout, /"ok":true/);
      broker.journal.append("applied", id, { path: "src/a.ts", newSha256: staged.stagedSha256, fileId: base.fileId });
      const recovery = broker.recover();
      assert.equal(recovery.status, "rolled_back");
      assert.ok(recovery.reasons.some((reason) => /partially applied/.test(reason)));
      assert.equal(text(r, "src/a.ts"), "export const a = 1;\n");
      assert.equal(text(r, "src/b.ts"), "export const b = 1;\n");
    } finally {
      broker.close();
    }
  });

  it("escalates instead of guessing when the file changed although nothing was applied", () => {
    const r = rig();
    using(r, (broker) => {
      broker.receive(frame(r, "src/eta.ts", FIXED));
      appendFileSync(r.at("src/eta.ts"), "// unexplained change\n");
      assert.equal(broker.recover().status, "escalate");
      assert.equal(text(r), `${SOURCE}// unexplained change\n`, "recovery never overwrites an unexplained file");
      assert.equal(broker.apply().ok, false);
    });
  });
});

describe("broker: journal integrity", { skip: !windows }, () => {
  type Doc = { records: Record<string, unknown>[] };
  const rewrite = (path: string, change: (doc: Doc) => void): void => {
    const doc = JSON.parse(readFileSync(path, "utf8")) as Doc;
    change(doc);
    writeFileSync(path, JSON.stringify(doc));
  };
  const populated = (): Rig => {
    const r = rig();
    using(r, (broker) => {
      broker.receive(frame(r, "src/eta.ts", FIXED));
      broker.apply();
    });
    return r;
  };

  it("detects an edited record, a removed record, a reordered chain, a truncated file and a second init", () => {
    const mutations: ((doc: Doc) => void)[] = [
      (doc) => { (doc.records[2]?.data as Record<string, unknown>).path = "src/other.ts"; },
      (doc) => { doc.records.splice(2, 1); },
      (doc) => { doc.records.reverse(); },
      (doc) => { doc.records.push({ ...doc.records[0] }); }
    ];
    for (const mutate of mutations) {
      const r = populated();
      rewrite(r.config.journalPath, mutate);
      assert.equal(inspectJournal(r.config.journalPath).status, "corrupt");
      assert.throws(() => RepairBroker.resume(r.config), JournalError);
    }
    const truncated = populated();
    writeFileSync(truncated.config.journalPath, readFileSync(truncated.config.journalPath, "utf8").slice(0, 200));
    assert.throws(() => RepairBroker.resume(truncated.config), JournalError);
  });

  it("refuses to resume a journal that belongs to another authorization or baseline, or to recreate one", () => {
    const r = populated();
    assert.throws(() => RepairBroker.resume({ ...r.config, planDigest: sha256Hex("another plan") }), BrokerError);
    assert.throws(() => RepairBroker.resume({ ...r.config, baseline: [{ ...baselineOf(r), sha256: sha256Hex("x") }] }), BrokerError);
    assert.throws(() => RepairBroker.init(r.config), JournalError);
  });

  it("refuses a baseline that does not cover exactly the authorized files", () => {
    const r = rig();
    assert.throws(() => RepairBroker.init({ ...r.config, baseline: [] }), BrokerError);
    assert.throws(() => RepairBroker.init({ ...r.config, baseline: [{ ...baselineOf(r), fileId: "short" }] }), BrokerError);
  });
});

describe("broker: supervisor killed at every transition (real process kill, new-process recovery)", { skip: !windows }, () => {
  const child = join(dirname(fileURLToPath(import.meta.url)), "broker-crash-child.ts");
  const run = (r: Rig, spec: Record<string, unknown>) => {
    const { helper: _helper, hooks: _hooks, ...config } = r.config;
    return spawnSync(process.execPath, [child, JSON.stringify({ config, framesBase64: [frame(r, "src/eta.ts", FIXED).toString("base64")], apply: true, verify: true, mode: "init", ...spec })], { encoding: "utf8", timeout: 120_000 });
  };

  const finishAfterCrash = (r: Rig): void => {
    const broker = RepairBroker.resume(r.config);
    try {
      broker.recover();
      broker.receive(frame(r, "src/eta.ts", FIXED));
      broker.apply();
      broker.verify();
      assert.equal(text(r), FIXED, "the authorized replacement ends up on disk");
      assert.equal(broker.journal.records.filter((record) => record.kind === "applied").length, 1, "applied exactly once");
      assert.equal(broker.journal.records.some((record) => record.kind === "escalated" || record.kind === "rolled_back"), false);
      assert.equal(broker.journal.records.filter((record) => record.kind === "verified").length, 1);
      assert.equal(inspectJournal(r.config.journalPath).status, "ok");
    } finally {
      broker.close();
    }
  };

  const points: [BrokerCrashPoint, string][] = [["after_received", SOURCE], ["after_validated", SOURCE], ["after_staged", SOURCE], ["after_apply_intended", SOURCE], ["after_replace", FIXED], ["after_applied", FIXED], ["after_verified", FIXED]];
  for (const [point, expected] of points) {
    it(`recovers exactly once after the supervisor is killed at ${point}`, () => {
      const r = rig();
      const result = run(r, { crashAt: point });
      assert.notEqual(result.status, 0, "the child must have been killed");
      assert.equal(result.stdout, "", "the child must not have finished");
      assert.equal(text(r), expected, "the file holds exactly what the kill point implies and is never torn");
      finishAfterCrash(r);
    });
  }

  for (let append = 0; append <= 5; append += 1) {
    it(`recovers when killed after the journal's temp file is written but before publication (append ${append})`, () => {
      const r = rig();
      const result = run(r, { appendCrashAt: append });
      assert.notEqual(result.status, 0);
      const state = text(r);
      assert.ok(state === SOURCE || state === FIXED);
      assert.equal(inspectJournal(r.config.journalPath).status, "ok", "the previous complete journal survives");
      finishAfterCrash(r);
    });
  }

  it("recover() never applies anything on its own", () => {
    const r = rig();
    const result = run(r, { crashAt: "after_staged", apply: false, verify: false });
    assert.notEqual(result.status, 0);
    const broker = RepairBroker.resume(r.config);
    try {
      assert.equal(broker.recover().status, "resumable");
      assert.equal(text(r), SOURCE, "recover() never applies");
    } finally {
      broker.close();
    }
  });
});
