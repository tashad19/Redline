import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { writeFileAtomic } from "../engine/fs-util.ts";
import { git, gitText, splitNul } from "./git.ts";
import { isInside, pathKey } from "./paths.ts";
import { isWorkerProtectedPath, type ApprovedScope } from "./policy.ts";
import {
  DEFAULT_SNAPSHOT_LIMITS,
  ignoredAmong,
  snapshotGitMetadata,
  snapshotTree,
  treeDigest,
  type EntrySig,
  type GitMetadata,
  type SnapshotLimits,
  type TreeSnapshot
} from "./snapshot.ts";
import { canonicalJson, compareCodeUnits, isRecord, sha256Hex } from "./util.ts";

export type WorktreeBaseline = {
  schemaVersion: 1;
  capturedAt: string;
  worktree: string;
  headSha: string;
  /** `refs/heads/...`, or "" when HEAD is detached. */
  branchRef: string;
  /** Digest of the index's content (`ls-files -s` and `-v`), which is stable across git's stat refreshes. */
  indexDigest: string;
  tree: TreeSnapshot;
  git: GitMetadata;
};

export class BaselineError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`no safe baseline can be captured: ${problems.join("; ")}`);
    this.name = "BaselineError";
    this.problems = problems;
  }
}

function indexDigestOf(worktree: string): string {
  const staged = git(worktree, ["ls-files", "-s", "-z"]);
  const tags = git(worktree, ["ls-files", "-v", "-z"]);
  return sha256Hex(Buffer.concat([staged, Buffer.from("\u0001"), tags]));
}

type PorcelainEntry = { code: string; path: string };

/** `git status --porcelain=v2 -z`, renames disabled by configuration: one record per path. */
function statusEntries(worktree: string): PorcelainEntry[] {
  const records = splitNul(git(worktree, ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored=no"]));
  const out: PorcelainEntry[] = [];
  for (const record of records) {
    const kind = record[0];
    if (kind === "?" || kind === "!") {
      out.push({ code: kind, path: record.slice(2) });
    } else if (kind === "1") {
      const match = /^1 (\S+) \S+ \S+ \S+ \S+ \S+ \S+ ([\s\S]*)$/.exec(record);
      if (match === null) throw new Error(`unparseable status record: ${record.slice(0, 60)}`);
      out.push({ code: match[1] as string, path: match[2] as string });
    } else if (kind === "u") {
      const match = /^u (\S+) \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ ([\s\S]*)$/.exec(record);
      if (match === null) throw new Error(`unparseable status record: ${record.slice(0, 60)}`);
      out.push({ code: `u${match[1]}`, path: match[2] as string });
    } else {
      throw new Error(`unexpected status record kind "${String(kind)}"`);
    }
  }
  return out;
}

/**
 * Records the authorized starting point of a worktree: HEAD, index content, every file in the tree with its hash (ignored files
 * included), and the git administrative files. The worktree must be clean and free of links and submodules, and every file in
 * the scope must already exist, because a worker may modify an approved file but never create one.
 */
export function captureBaseline(options: { worktree: string; scope: ApprovedScope; limits?: SnapshotLimits; now?: () => Date }): WorktreeBaseline {
  const worktree = realpathSync.native(resolve(options.worktree));
  const limits = options.limits ?? DEFAULT_SNAPSHOT_LIMITS;
  const problems: string[] = [];
  const headSha = gitText(worktree, ["rev-parse", "HEAD"]).trim();
  const branchRef = gitText(worktree, ["symbolic-ref", "-q", "HEAD"], { okStatuses: [1] }).trim();
  const dirty = statusEntries(worktree);
  if (dirty.length > 0) problems.push(`the worktree is not clean: ${dirty.slice(0, 5).map((entry) => `${entry.code} ${entry.path}`).join(", ")}`);
  const staged = splitNul(git(worktree, ["ls-files", "-s", "-z"]));
  if (staged.some((line) => line.startsWith("160000 "))) problems.push("the repository contains a submodule (gitlink)");
  const tree = snapshotTree(worktree, limits);
  for (const [path, entry] of Object.entries(tree.entries)) {
    if (entry.kind === "symlink") problems.push(`${path} is a symbolic link or junction`);
    if (entry.kind === "other") problems.push(`${path} is a special file`);
  }
  for (const anomaly of tree.anomalies) problems.push(`${anomaly.path} ${anomaly.why}`);
  const files = new Map(Object.entries(tree.entries).map(([path, entry]) => [pathKey(path), entry]));
  for (const path of options.scope.editable) {
    const entry = files.get(pathKey(path));
    if (entry === undefined) problems.push(`the scope names ${path}, which does not exist`);
    else if (entry.kind !== "file") problems.push(`the scope names ${path}, which is not a regular file`);
  }
  if (problems.length > 0) throw new BaselineError(problems);
  return {
    schemaVersion: 1,
    capturedAt: (options.now ?? (() => new Date()))().toISOString(),
    worktree,
    headSha,
    branchRef,
    indexDigest: indexDigestOf(worktree),
    tree,
    git: snapshotGitMetadata(worktree, limits)
  };
}

export type ViolationKind =
  | "unauthorized_modification"
  | "protected_file_modified"
  | "untracked_file_created"
  | "ignored_file_created"
  | "directory_created"
  | "directory_deleted"
  | "file_deleted"
  | "rename_or_move"
  | "type_changed"
  | "symlink_introduced"
  | "symlink_escape"
  | "special_file"
  | "head_moved"
  | "branch_changed"
  | "staged_changes"
  | "index_modified"
  | "submodule_or_gitlink"
  | "git_metadata_changed"
  | "too_many_files_changed"
  | "diff_too_large";

export type Violation = { kind: ViolationKind; path?: string; detail: string };

export type ValidationResult = {
  /** `indeterminate` means the complete state could not be established; it is treated as a failure by every caller. */
  status: "passed" | "failed" | "indeterminate";
  violations: Violation[];
  incomplete: string[];
  /** Authorized files whose content changed. */
  changedAuthorized: string[];
  noChanges: boolean;
  /** Fingerprint of the whole observed state (tree, git metadata, HEAD, index): equal digests mean nothing changed in between. */
  stateDigest: string;
  checkedAt: string;
  stats: { entries: number; bytesHashed: number };
};

function symlinkEscapes(worktree: string, rel: string, target: string): string | null {
  const link = resolve(worktree, ...rel.split("/"));
  const resolved = resolve(dirname(link), target);
  let real = resolved;
  try {
    real = realpathSync.native(link);
  } catch {
    // A dangling link is judged by where it points.
  }
  return isInside(worktree, real) && isInside(worktree, resolved) ? null : `points to ${real === resolved ? resolved : `${resolved} (${real})`}`;
}

/** Compares the worktree against `baseline`. Fails closed: any state that cannot be read is `indeterminate`, never `passed`. */
export function validateWorktree(options: {
  worktree: string;
  baseline: WorktreeBaseline;
  scope: ApprovedScope;
  limits?: SnapshotLimits;
  now?: () => Date;
  /** Paths that are tool-generated byproducts (caches, an empty tool directory) rather than worker changes; skipped by the tree comparison only. */
  tolerate?: (path: string, kind: EntrySig["kind"]) => boolean;
}): ValidationResult {
  const { baseline, scope } = options;
  const limits = options.limits ?? DEFAULT_SNAPSHOT_LIMITS;
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  const violations: Violation[] = [];
  const incomplete: string[] = [];
  const add = (kind: ViolationKind, detail: string, path?: string): void => {
    violations.push(path === undefined ? { kind, detail } : { kind, path, detail });
  };
  const attempt = <T>(label: string, work: () => T): T | undefined => {
    try {
      return work();
    } catch (error) {
      incomplete.push(`${label}: ${(error as Error).message}`);
      return undefined;
    }
  };

  let worktree: string;
  try {
    worktree = realpathSync.native(resolve(options.worktree));
  } catch (error) {
    return finish([], [`worktree: ${(error as Error).message}`], [], "", checkedAt, 0, 0);
  }
  if (pathKey(worktree) !== pathKey(baseline.worktree)) incomplete.push(`worktree ${worktree} is not the baseline's ${baseline.worktree}`);

  const current = attempt("filesystem snapshot", () => snapshotTree(worktree, limits));
  if (current === undefined) return finish(violations, incomplete, [], "", checkedAt, 0, 0);

  const editable = new Map(scope.editable.map((path) => [pathKey(path), path]));
  const changedAuthorized: string[] = [];
  const fsChanged = new Set<string>();
  const added: string[] = [];
  const removedFiles = new Map<string, string[]>();
  const base = baseline.tree.entries;
  const cur = current.entries;

  for (const path of new Set([...Object.keys(base), ...Object.keys(cur)])) {
    const before: EntrySig | undefined = base[path];
    const after: EntrySig | undefined = cur[path];
    const seenKind = (after ?? before)?.kind;
    if (seenKind !== undefined && options.tolerate?.(path, seenKind) === true) continue;
    if (path === ".git") {
      if (JSON.stringify(before) !== JSON.stringify(after)) add("git_metadata_changed", ".git entry changed", ".git");
      continue;
    }
    if (before === undefined && after !== undefined) {
      fsChanged.add(path);
      if (after.kind === "file") added.push(path);
      else if (after.kind === "dir") add("directory_created", "a directory was created", path);
      else if (after.kind === "symlink") add("symlink_introduced", `a link was created (${after.target})`, path);
      else add("special_file", "a special file was created", path);
    } else if (before !== undefined && after === undefined) {
      fsChanged.add(path);
      if (before.kind === "dir") add("directory_deleted", "a directory was deleted", path);
      else add("file_deleted", "a file was deleted", path);
      if (before.kind === "file") removedFiles.set(before.sha256, [...(removedFiles.get(before.sha256) ?? []), path]);
    } else if (before !== undefined && after !== undefined) {
      if (before.kind !== after.kind) {
        fsChanged.add(path);
        add("type_changed", `${before.kind} became ${after.kind}`, path);
      } else if (before.kind === "file" && after.kind === "file" && before.sha256 !== after.sha256) {
        fsChanged.add(path);
        if (editable.has(pathKey(path))) changedAuthorized.push(path);
        else add(isWorkerProtectedPath(path) ? "protected_file_modified" : "unauthorized_modification", "content changed outside the authorized scope", path);
      } else if (before.kind === "symlink" && after.kind === "symlink" && before.target !== after.target) {
        fsChanged.add(path);
        add("type_changed", "a link was retargeted", path);
      }
    }
  }

  const ignored = attempt("ignored-file classification", () => ignoredAmong(worktree, added));
  for (const path of added) {
    const entry = cur[path] as EntrySig;
    const kind: ViolationKind = ignored?.has(path) ? "ignored_file_created" : "untracked_file_created";
    add(kind, ignored === undefined ? "a file was created (ignored status unknown)" : ignored.has(path) ? "an ignored file was created" : "an untracked file was created", path);
    if (entry.kind === "file" && removedFiles.has(entry.sha256)) add("rename_or_move", `same content as deleted ${(removedFiles.get(entry.sha256) ?? []).join(", ")}`, path);
  }

  for (const [path, entry] of Object.entries(cur)) {
    if (entry.kind !== "symlink") continue;
    const escape = symlinkEscapes(worktree, path, entry.target);
    if (escape !== null) add("symlink_escape", `link ${escape}`, path);
  }
  const knownAnomalies = new Set(baseline.tree.anomalies.map((anomaly) => anomaly.path));
  for (const anomaly of current.anomalies) if (!knownAnomalies.has(anomaly.path)) add("symlink_escape", `directory ${anomaly.why}`, anomaly.path);

  const head = attempt("HEAD", () => gitText(worktree, ["rev-parse", "HEAD"]).trim());
  if (head !== undefined && head !== baseline.headSha) add("head_moved", `HEAD is ${head}, baseline ${baseline.headSha}`);
  const branch = attempt("branch", () => gitText(worktree, ["symbolic-ref", "-q", "HEAD"], { okStatuses: [1] }).trim());
  if (branch !== undefined && branch !== baseline.branchRef) add("branch_changed", `HEAD is "${branch}", baseline "${baseline.branchRef}"`);
  const indexDigest = attempt("index", () => indexDigestOf(worktree));
  if (indexDigest !== undefined && indexDigest !== baseline.indexDigest) add("index_modified", "the index differs from the baseline");
  attempt("staged changes", () => {
    const records = splitNul(git(worktree, ["diff", "--cached", "--name-status", "-z", "--no-ext-diff", "--no-textconv", "--no-renames", baseline.headSha]));
    for (let i = 0; i + 1 < records.length; i += 2) add("staged_changes", `staged (${records[i]})`, records[i + 1]);
  });
  attempt("gitlinks", () => {
    if (splitNul(git(worktree, ["ls-files", "-s", "-z"])).some((line) => line.startsWith("160000 "))) add("submodule_or_gitlink", "the index contains a gitlink");
  });

  const metadata = attempt("git metadata", () => snapshotGitMetadata(worktree, limits));
  if (metadata !== undefined) {
    if (metadata.dotGit !== baseline.git.dotGit || pathKey(metadata.gitDir) !== pathKey(baseline.git.gitDir) || pathKey(metadata.commonDir) !== pathKey(baseline.git.commonDir)) {
      add("git_metadata_changed", "the .git layout points somewhere else");
    }
    for (const key of new Set([...Object.keys(baseline.git.files), ...Object.keys(metadata.files)])) {
      const before = baseline.git.files[key];
      const after = metadata.files[key];
      if (before !== after) add("git_metadata_changed", before === undefined ? "git file added" : after === undefined ? "git file removed" : "git file changed", key);
    }
  }

  attempt("git status cross-check", () => {
    for (const entry of statusEntries(worktree)) {
      if (!fsChanged.has(entry.path)) incomplete.push(`git reports ${entry.code} ${entry.path} but the filesystem comparison did not`);
    }
  });

  if (changedAuthorized.length > scope.limits.maxChangedFiles) add("too_many_files_changed", `${changedAuthorized.length} files changed, limit ${scope.limits.maxChangedFiles}`);
  if (changedAuthorized.length > 0) {
    attempt("diff size", () => {
      const records = git(worktree, ["diff", "--numstat", "-z", "--no-ext-diff", "--no-textconv", "--no-renames", baseline.headSha, "--", ...changedAuthorized]).toString("utf8").split("\0");
      let lines = 0;
      for (const record of records) {
        if (record === "") continue;
        const [addedLines, removedLines] = record.split("\t");
        if (addedLines === "-" || removedLines === "-") add("diff_too_large", "binary change", record.split("\t")[2]);
        else lines += Number(addedLines) + Number(removedLines);
      }
      if (lines > scope.limits.maxChangedLines) add("diff_too_large", `${lines} changed lines, limit ${scope.limits.maxChangedLines}`);
    });
  }

  const stateDigest = sha256Hex(
    canonicalJson({ tree: treeDigest(current), git: metadata?.files ?? null, head: head ?? null, branch: branch ?? null, index: indexDigest ?? null })
  );
  return finish(violations, incomplete, changedAuthorized.sort(compareCodeUnits), stateDigest, checkedAt, Object.keys(cur).length, current.totalBytes);
}

function finish(violations: Violation[], incomplete: string[], changedAuthorized: string[], stateDigest: string, checkedAt: string, entries: number, bytes: number): ValidationResult {
  const status: ValidationResult["status"] = violations.length > 0 ? "failed" : incomplete.length > 0 ? "indeterminate" : "passed";
  return {
    status,
    violations,
    incomplete,
    changedAuthorized,
    noChanges: status === "passed" && changedAuthorized.length === 0,
    stateDigest,
    checkedAt,
    stats: { entries, bytesHashed: bytes }
  };
}

const BASELINE_FORMAT = "redline-worktree-baseline";

export const baselineDigest = (baseline: WorktreeBaseline): string => sha256Hex(canonicalJson(baseline));

export function saveBaseline(path: string, baseline: WorktreeBaseline): string {
  mkdirSync(dirname(path), { recursive: true });
  const digest = baselineDigest(baseline);
  writeFileAtomic(path, JSON.stringify({ format: BASELINE_FORMAT, version: 1, digest, baseline }));
  return digest;
}

/** Loads a saved baseline and refuses it unless its digest matches (and the caller's expected digest, when given). */
export function loadBaseline(path: string, expectedDigest?: string): WorktreeBaseline {
  if (!existsSync(path)) throw new Error(`baseline ${path} does not exist`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`baseline ${path} is not valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(parsed) || parsed.format !== BASELINE_FORMAT || parsed.version !== 1 || !isRecord(parsed.baseline) || typeof parsed.digest !== "string") {
    throw new Error(`baseline ${path} is not a Redline baseline`);
  }
  const baseline = parsed.baseline as unknown as WorktreeBaseline;
  const actual = baselineDigest(baseline);
  if (actual !== parsed.digest) throw new Error(`baseline ${path} does not match its own digest (corrupted or edited)`);
  if (expectedDigest !== undefined && expectedDigest !== actual) throw new Error(`baseline ${path} is not the one the ledger recorded`);
  return baseline;
}
