import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { ensureNativeHelper, inspectFile, replaceFile, type NativeHelper } from "../src/repair/winnative.ts";
import { sha256Hex } from "../src/repair/util.ts";

// These tests exercise the real Windows helper on the real file system (NTFS): they prove REJECTION by handle-based
// verification of the target and its ancestors. They do not prove anything about other same-user processes' ability to tamper.
const windows = process.platform === "win32";
let helper: NativeHelper;
const root = windows ? mkdtempSync(join(tmpdir(), "redline-native-")) : "";

before(() => {
  if (windows) helper = ensureNativeHelper();
});
after(() => {
  if (windows) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let counter = 0;
function repo(): { dir: string; at: (rel: string) => string } {
  const dir = join(root, `r${(counter += 1)}`);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "eta.ts"), "export const eta = 1;\n");
  writeFileSync(join(dir, "src", "other.ts"), "export const other = 1;\n");
  return { dir, at: (rel) => join(dir, ...rel.split("/")) };
}
const SOURCE = "export const eta = 1;\n";
const content = (name: string, text: string): string => {
  const file = join(root, `content-${(counter += 1)}-${name}`);
  writeFileSync(file, text);
  return file;
};
const inspect = (dir: string, rel: string) => inspectFile(helper, dir, rel, { maxBytes: 1024 * 1024 });
const codeOf = (outcome: { ok: boolean }): string => (outcome.ok ? "ok" : (outcome as unknown as { code: string }).code);

describe("native helper: handle-based inspection (real NTFS)", { skip: !windows }, () => {
  it("reads a regular file and reports its hash, single link and default stream only", () => {
    const r = repo();
    const found = inspect(r.dir, "src/eta.ts");
    assert.ok(found.ok);
    if (found.ok) {
      assert.equal(found.sha256, sha256Hex(SOURCE));
      assert.equal(found.links, 1);
      assert.deepEqual(found.streams, ["::$DATA"]);
      assert.match(found.fileId, /^[0-9a-f]{48}$/);
    }
  });

  it("rejects a file that carries an alternate data stream", () => {
    const r = repo();
    writeFileSync(`${r.at("src/eta.ts")}:hidden`, "payload");
    assert.equal(codeOf(inspect(r.dir, "src/eta.ts")), "alternate_streams");
  });

  it("rejects a hard-linked file, whichever name is used", () => {
    const r = repo();
    linkSync(r.at("src/eta.ts"), r.at("src/alias.ts"));
    assert.equal(codeOf(inspect(r.dir, "src/eta.ts")), "hard_links");
    assert.equal(codeOf(inspect(r.dir, "src/alias.ts")), "hard_links");
  });

  it("rejects a junction used as an ancestor directory, and never reads through it", () => {
    const r = repo();
    const outside = join(root, `outside-${(counter += 1)}`);
    mkdirSync(outside);
    writeFileSync(join(outside, "eta.ts"), "export const stolen = 1;\n");
    rmSync(r.at("src"), { recursive: true });
    symlinkSync(outside, r.at("src"), "junction");
    assert.equal(codeOf(inspect(r.dir, "src/eta.ts")), "reparse_point");
  });

  it("rejects a junction that is the root itself", () => {
    const r = repo();
    const link = join(root, `rootlink-${(counter += 1)}`);
    symlinkSync(r.dir, link, "junction");
    assert.ok(["reparse_point", "root_mismatch"].includes(codeOf(inspect(link, "src/eta.ts"))));
  });

  it("rejects a file symbolic link when the platform lets the test create one", (t) => {
    const r = repo();
    try {
      symlinkSync(r.at("src/other.ts"), r.at("src/link.ts"), "file");
    } catch (error) {
      if ((error as { code?: string }).code === "EPERM") return t.skip("creating file symlinks needs a privilege this account lacks");
      throw error;
    }
    assert.equal(codeOf(inspect(r.dir, "src/link.ts")), "reparse_point");
  });

  it("requires the exact on-disk spelling: a case variant is a different, rejected path", () => {
    const r = repo();
    assert.equal(codeOf(inspect(r.dir, "src/ETA.ts")), "path_mismatch");
    assert.equal(codeOf(inspect(r.dir, "SRC/eta.ts")), "path_mismatch");
  });

  it("rejects 8.3 aliases, traversal, absolute and stream syntax, trailing dots and device names", () => {
    const r = repo();
    mkdirSync(r.at("averylongdirectoryname"));
    writeFileSync(r.at("averylongdirectoryname/file.ts"), "x\n");
    for (const rel of ["averylo~1/file.ts", "../r1/src/eta.ts", "src/../src/eta.ts", "C:/Windows/win.ini", "src/eta.ts:stream", "src/eta.ts::$DATA", "src/eta.ts.", "src/eta.ts ", "src/NUL", "src/CON.ts", "src//eta.ts", "src\\eta.ts", "//server/share/x.ts"]) {
      assert.notEqual(codeOf(inspect(r.dir, rel)), "ok", rel);
    }
  });

  it("rejects a directory, a missing file and an oversized file", () => {
    const r = repo();
    assert.ok(["not_a_file", "access_denied"].includes(codeOf(inspect(r.dir, "src"))), "a directory is never accepted as a target");
    assert.equal(codeOf(inspect(r.dir, "src/missing.ts")), "not_found");
    assert.equal(codeOf(inspectFile(helper, r.dir, "src/eta.ts", { maxBytes: 5 })), "too_large");
  });

  it("rejects a UNC root", () => {
    assert.ok(["unsafe_root", "root_mismatch"].includes(codeOf(inspect("\\\\localhost\\c$\\Windows", "win.ini"))));
  });
});

describe("native helper: handle-based replacement (real NTFS)", { skip: !windows }, () => {
  const request = (r: ReturnType<typeof repo>, overrides: Partial<Parameters<typeof replaceFile>[1]> = {}) => {
    const found = inspect(r.dir, "src/eta.ts");
    assert.ok(found.ok);
    return {
      root: r.dir,
      rel: "src/eta.ts",
      expectSha256: found.ok ? found.sha256 : null,
      expectFileId: found.ok ? found.fileId : null,
      contentFile: content("new.ts", "export const eta = 2;\n"),
      preImageOut: join(root, `pre-${(counter += 1)}.bin`),
      ...overrides
    };
  };

  it("replaces the file in place, keeps its identity, and saves the exact pre-image", () => {
    const r = repo();
    const input = request(r);
    const before = inspect(r.dir, "src/eta.ts");
    const outcome = replaceFile(helper, input);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.equal(readFileSync(r.at("src/eta.ts"), "utf8"), "export const eta = 2;\n");
    assert.equal(readFileSync(input.preImageOut as string, "utf8"), SOURCE);
    const after = inspect(r.dir, "src/eta.ts");
    assert.ok(before.ok && after.ok && before.fileId === after.fileId);
  });

  it("refuses a stale baseline hash, a different file identity and a missing check, changing nothing", () => {
    const r = repo();
    const stale = replaceFile(helper, request(r, { expectSha256: sha256Hex("something else") }));
    assert.equal(codeOf(stale), "stale_baseline");
    const wrongId = replaceFile(helper, request(r, { expectFileId: "0".repeat(48) }));
    assert.equal(codeOf(wrongId), "identity_mismatch");
    assert.equal(readFileSync(r.at("src/eta.ts"), "utf8"), SOURCE);
    const unchecked = spawnSync(helper.exe, ["replace", r.dir, "src/eta.ts", "-", "-", content("c.ts", "x\n"), "-"], { encoding: "utf8" });
    assert.match(unchecked.stdout, /"ok":false/);
    assert.equal(readFileSync(r.at("src/eta.ts"), "utf8"), SOURCE);
  });

  it("refuses an ADS-bearing, hard-linked or junction-redirected target without writing anything", () => {
    const withStream = repo();
    writeFileSync(`${withStream.at("src/eta.ts")}:s`, "x");
    assert.equal(codeOf(replaceFile(helper, { ...request(repo()), root: withStream.dir })), "alternate_streams");
    assert.equal(readFileSync(withStream.at("src/eta.ts"), "utf8"), SOURCE);

    const linked = repo();
    linkSync(linked.at("src/eta.ts"), linked.at("src/alias.ts"));
    assert.equal(codeOf(replaceFile(helper, { ...request(repo()), root: linked.dir })), "hard_links");
    assert.equal(readFileSync(linked.at("src/alias.ts"), "utf8"), SOURCE);

    const redirected = repo();
    const outside = join(root, `decoy-${(counter += 1)}`);
    mkdirSync(outside);
    writeFileSync(join(outside, "eta.ts"), SOURCE);
    rmSync(redirected.at("src"), { recursive: true });
    symlinkSync(outside, redirected.at("src"), "junction");
    assert.equal(codeOf(replaceFile(helper, { ...request(repo()), root: redirected.dir })), "reparse_point");
    assert.equal(readFileSync(join(outside, "eta.ts"), "utf8"), SOURCE);
  });

  it("is refused while another process holds the file open for writing", async () => {
    const r = repo();
    const input = request(r);
    const holder = spawn(process.execPath, ["-e", `const fs=require('fs');const fd=fs.openSync(${JSON.stringify(r.at("src/eta.ts"))},'r+');process.stdout.write('held\\n');setInterval(()=>{},1000);`], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
      assert.equal(codeOf(replaceFile(helper, input)), "sharing_violation");
      assert.equal(readFileSync(r.at("src/eta.ts"), "utf8"), SOURCE);
    } finally {
      holder.kill();
    }
  });

  it("a process killed after verification changes nothing; one killed mid-write leaves a recoverable torn file", () => {
    const r = repo();
    const first = replaceFile(helper, { ...request(r), fault: "after_verify" });
    assert.equal(codeOf(first), "no_result");
    assert.equal(readFileSync(r.at("src/eta.ts"), "utf8"), SOURCE);

    const torn = repo();
    const big = "export const eta = " + "9".repeat(200) + ";\n";
    const input = request(torn, { contentFile: content("big.ts", big) });
    assert.equal(codeOf(replaceFile(helper, { ...input, fault: "mid_write" })), "no_result");
    const tornText = readFileSync(torn.at("src/eta.ts"), "utf8");
    assert.notEqual(tornText, SOURCE);
    assert.notEqual(tornText, big);
    // The saved pre-image restores it deterministically, using the file identity because the hash is now unknown.
    const restored = replaceFile(helper, { root: torn.dir, rel: "src/eta.ts", expectSha256: null, expectFileId: input.expectFileId, contentFile: input.preImageOut as string, preImageOut: null });
    assert.ok(restored.ok, JSON.stringify(restored));
    assert.equal(readFileSync(torn.at("src/eta.ts"), "utf8"), SOURCE);
  });

  it("never lets a concurrent directory swap redirect a write outside the verified chain", async () => {
    const r = repo();
    const decoyDir = join(root, `decoy-${(counter += 1)}`);
    mkdirSync(decoyDir);
    writeFileSync(join(decoyDir, "eta.ts"), SOURCE);
    const stopFile = join(r.dir, "stop");
    const swapper = spawn(process.execPath, ["-e", `
      const fs=require('fs');const dir=${JSON.stringify(r.dir)};const decoy=${JSON.stringify(decoyDir)};
      const expected = error => ['EPERM','EACCES','EBUSY','ENOENT'].includes(error.code);
      const pause = new Int32Array(new SharedArrayBuffer(4));
      const restore = operation => {
        const deadline=Date.now()+5000;
        for (;;) {
          try { operation(); return; }
          catch(error) {
            if (!['EPERM','EACCES','EBUSY'].includes(error.code) || Date.now()>=deadline) throw error;
            Atomics.wait(pause,0,0,10);
          }
        }
      };
      let n=0;const end=Date.now()+6000;
      while(Date.now()<end && !fs.existsSync(${JSON.stringify(stopFile)})){
        try { fs.renameSync(dir+'\\\\src',dir+'\\\\src_hold'); }
        catch(error) { if (expected(error)) continue; throw error; }
        try { fs.symlinkSync(decoy,dir+'\\\\src','junction'); n++; }
        catch(error) { if (!expected(error)) throw error; }
        finally {
          // Failed junction creation can leave its empty directory behind.
          restore(() => {
            try { fs.rmdirSync(dir+'\\\\src'); }
            catch(error) { if (error.code !== 'ENOENT') throw error; }
          });
          restore(() => fs.renameSync(dir+'\\\\src_hold',dir+'\\\\src'));
        }
      }
      process.stdout.write(String(n));`], { stdio: ["ignore", "pipe", "pipe"] });
    const stopped = once(swapper, "close");
    let stdout = "", stderr = "";
    swapper.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    swapper.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    try {
      for (let i = 0; i < 12; i += 1) {
        const current = inspectFile(helper, r.dir, "src/eta.ts", { maxBytes: 4096 });
        if (!current.ok) continue;
        const contentFile = content(`n${i}.ts`, `export const eta = ${i + 10};\n`);
        const outcome = replaceFile(helper, { root: r.dir, rel: "src/eta.ts", expectSha256: current.sha256, expectFileId: current.fileId, contentFile, preImageOut: null });
        if (!outcome.ok) assert.ok(["not_found", "reparse_point", "path_mismatch", "sharing_violation", "access_denied", "io_error"].includes(outcome.code), outcome.code);
      }
    } finally {
      writeFileSync(stopFile, "");
      await stopped;
    }
    assert.equal(swapper.exitCode, 0, stderr);
    assert.ok(Number(stdout) > 0, "the race must exercise at least one successful junction swap");
    assert.equal(readFileSync(join(decoyDir, "eta.ts"), "utf8"), SOURCE, "the file behind the junction must never be written");
    const final = readFileSync(r.at("src/eta.ts"), "utf8");
    assert.match(final, /^export const eta = \d+;\n$/, "the real file is never left torn");
  });
});