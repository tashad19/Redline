import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { preflightReplacement, ProposalError, type ProposalBaseline } from "../src/repair/proposal.ts";

const baseline: ProposalBaseline = { path: "src/shipments/eta.ts", sha256: "a".repeat(64) };
const frame = (overrides: Record<string, unknown> = {}): Buffer => Buffer.from(JSON.stringify({
  version: 1,
  id: "1".repeat(32),
  path: baseline.path,
  baselineSha256: baseline.sha256,
  contentBase64: Buffer.from("export const eta = 1;\n").toString("base64"),
  ...overrides
}));

describe("replacement proposal preflight", () => {
  it("parses a bounded canonical replacement without applying it", () => {
    const proposal = preflightReplacement(frame(), baseline);
    assert.equal(proposal.path, baseline.path);
    assert.equal(proposal.content.toString(), "export const eta = 1;\n");
  });

  it("rejects malformed, ambiguous, duplicate, noncanonical and oversized frames", () => {
    const good = frame().toString();
    for (const raw of [
      "", "{", `${good}\n`, good.replace('"version":1', '"version":1,"version":1'),
      good.replace('"version":1', '"version":1,"extra":true'),
      frame({ version: 2 }).toString(), frame({ id: "bad" }).toString(),
      " ".repeat(1_500_000)
    ]) {
      assert.throws(() => preflightReplacement(Buffer.from(raw), baseline), ProposalError);
    }
    assert.throws(() => preflightReplacement(Buffer.from([0xff]), baseline), ProposalError);
  });

  it("rejects mismatched, traversing, alternate-stream and case-ambiguous paths", () => {
    for (const path of [
      "src/shipments/other.ts", "src/shipments/ETA.ts", "../src/shipments/eta.ts",
      "src/shipments/eta.ts:stream", "src\\shipments\\eta.ts", "/src/shipments/eta.ts",
      "src/shipments/eta.ts.", "src/shipments//eta.ts"
    ]) {
      assert.throws(() => preflightReplacement(frame({ path }), baseline), ProposalError, path);
    }
  });

  it("rejects protected, Windows device and non-source baseline paths", () => {
    for (const path of [
      "PACKAGE.JSON", ".GITHUB/workflows/build.ts", "tests/eta.test.ts", "src/AUTH/login.ts",
      "src/NUL.ts", "src/CON .ts", "src/COM1/file.ts", "src/eta.json"
    ]) {
      assert.throws(() => preflightReplacement(frame({ path }), { ...baseline, path }), ProposalError, path);
    }
  });

  it("rejects fabricated and malformed baseline digests", () => {
    assert.throws(() => preflightReplacement(frame({ baselineSha256: "b".repeat(64) }), baseline), /baseline does not match/);
    assert.throws(() => preflightReplacement(frame({ baselineSha256: "bad" }), baseline), ProposalError);
    assert.throws(() => preflightReplacement(frame(), { ...baseline, sha256: "bad" }), ProposalError);
  });

  it("rejects empty, binary, invalid, noncanonical and oversized replacement content", () => {
    for (const contentBase64 of [
      "", "YQ", "YQ===", "YW Jj", Buffer.from([0xff]).toString("base64"),
      Buffer.from([0x61, 0, 0x62]).toString("base64"), Buffer.alloc(1024 * 1024 + 1, 0x61).toString("base64")
    ]) {
      assert.throws(() => preflightReplacement(frame({ contentBase64 }), baseline), ProposalError);
    }
  });

  it("accepts a replacement exactly at the content size limit", () => {
    const content = Buffer.alloc(1024 * 1024, 0x61);
    assert.deepEqual(preflightReplacement(frame({ contentBase64: content.toString("base64") }), baseline).content, content);
  });
});
