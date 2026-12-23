import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { encodeProposalFrame, MAX_PROPOSAL_CONTENT_BYTES } from "./proposal.ts";
import { snapshotTree } from "./snapshot.ts";
import type { TrustedBaselineFile } from "./broker.ts";
import type { SnapshotManifest } from "./sandbox.ts";
import { sha256Hex } from "./util.ts";
import { inspectFile, type NativeHelper } from "./winnative.ts";

export type HarvestViolation = { path: string; code: string; detail: string };
export type HarvestResult = {
  /** One canonical replacement frame per authorized file whose content changed. Empty when there are violations. */
  frames: Buffer[];
  unchanged: string[];
  violations: HarvestViolation[];
};

/**
 * Reads what the worker left in its scratch copy, after the worker and every descendant have been terminated, and turns it into
 * replacement proposals. The worker did not submit anything: the supervisor pulls bytes out of a tree it treats as hostile.
 *
 *  - Every entry of the scratch tree is compared with the supervisor's own snapshot manifest. Anything the worker added,
 *    removed, retyped or changed outside the authorized files is a violation, and a violation voids the whole run.
 *  - Each authorized file is read through the handle-based helper, which rejects reparse points, hard links and alternate
 *    data streams. Only the default data stream's bytes are ever carried forward.
 *
 * Alternate data streams on files the worker was not authorized to change are not enumerated (they are never read), so they
 * neither reach the authoritative tree nor are reported.
 */
export function harvestWorkerChanges(input: {
  helper: NativeHelper;
  scratchRoot: string;
  editable: readonly string[];
  baseline: readonly TrustedBaselineFile[];
  manifest: SnapshotManifest;
  workDir: string;
}): HarvestResult {
  const violations: HarvestViolation[] = [];
  const editable = new Set(input.editable);
  const expected = new Map(input.manifest.files.map((file) => [file.path, file]));
  const expectedDirs = new Set<string>();
  for (const file of input.manifest.files) {
    const parts = file.path.split("/");
    for (let index = 1; index < parts.length; index += 1) expectedDirs.add(parts.slice(0, index).join("/"));
  }

  let tree;
  try {
    tree = snapshotTree(input.scratchRoot);
  } catch (error) {
    return { frames: [], unchanged: [], violations: [{ path: ".", code: "scratch_unreadable", detail: (error as Error).message }] };
  }
  for (const anomaly of tree.anomalies) violations.push({ path: anomaly.path, code: "reparse_point", detail: anomaly.why });
  for (const [path, signature] of Object.entries(tree.entries)) {
    const known = expected.get(path);
    if (signature.kind === "dir") {
      if (!expectedDirs.has(path)) violations.push({ path, code: "directory_created", detail: "a directory the snapshot did not contain" });
    } else if (signature.kind !== "file") {
      violations.push({ path, code: `${signature.kind}_created`, detail: "only regular files may exist in the scratch tree" });
    } else if (known === undefined) {
      violations.push({ path, code: "file_created", detail: "a file the snapshot did not contain" });
    } else if (signature.sha256 !== known.sha256 && !editable.has(path)) {
      violations.push({ path, code: "unauthorized_modification", detail: "a file outside the authorized scope was changed" });
    }
  }
  for (const known of input.manifest.files) {
    if (tree.entries[known.path] === undefined) violations.push({ path: known.path, code: "file_deleted", detail: "a snapshot file is missing from the scratch tree" });
  }

  const frames: Buffer[] = [];
  const unchanged: string[] = [];
  mkdirSync(input.workDir, { recursive: true });
  let counter = 0;
  for (const trusted of input.baseline) {
    const out = join(input.workDir, `harvest-${(counter += 1)}.bin`);
    rmSync(out, { force: true });
    const read = inspectFile(input.helper, input.scratchRoot, trusted.path, { maxBytes: MAX_PROPOSAL_CONTENT_BYTES, contentOut: out });
    if (!read.ok) {
      violations.push({ path: trusted.path, code: `scratch_${read.code}`, detail: read.message });
      continue;
    }
    if (read.sha256 === trusted.sha256) {
      unchanged.push(trusted.path);
      continue;
    }
    const content = readFileSync(out);
    if (sha256Hex(content) !== read.sha256) {
      violations.push({ path: trusted.path, code: "scratch_changed_while_reading", detail: "the content changed between hashing and copying" });
      continue;
    }
    frames.push(encodeProposalFrame({ id: sha256Hex(`${trusted.path}:${read.sha256}`).slice(0, 32), path: trusted.path, baselineSha256: trusted.sha256, content }));
  }
  return violations.length > 0 ? { frames: [], unchanged, violations } : { frames, unchanged, violations };
}
