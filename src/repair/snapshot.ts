import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { git, gitText } from "./git.ts";
import { pathKey } from "./paths.ts";
import { canonicalJson, sha256Hex } from "./util.ts";

export type EntrySig =
  | { kind: "file"; size: number; sha256: string }
  | { kind: "dir" }
  | { kind: "symlink"; target: string }
  | { kind: "other" };

export type SnapshotLimits = { maxEntries: number; maxFileBytes: number; maxTotalBytes: number; maxGitMetadataFiles: number };

export const DEFAULT_SNAPSHOT_LIMITS: SnapshotLimits = {
  maxEntries: 150_000,
  maxFileBytes: 64 * 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024 * 1024,
  maxGitMetadataFiles: 5_000
};

/** The complete state could not be read. A validator that hits this must fail closed, never report "nothing changed". */
export class SnapshotIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotIncompleteError";
  }
}

export type TreeSnapshot = {
  /** Keyed by repository-relative posix path. Directories are listed so that an added empty directory is noticed. */
  entries: Record<string, EntrySig>;
  /** Directories whose real location differs from where they appear (a junction, mount point or other reparse point). */
  anomalies: { path: string; why: string }[];
  totalBytes: number;
};

function hashFile(path: string, size: number, limits: SnapshotLimits): string {
  if (size > limits.maxFileBytes) throw new SnapshotIncompleteError(`${path} is ${size} bytes, over the ${limits.maxFileBytes} byte hashing limit`);
  const fd = openSync(path, "r");
  try {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    while ((read = readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, read));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/**
 * Walks the worktree with `lstat` (links are recorded, never followed) and hashes every regular file: tracked, untracked and
 * ignored alike. `.git` is recorded but not entered; its contents are covered by `snapshotGitMetadata`.
 */
export function snapshotTree(root: string, limits: SnapshotLimits = DEFAULT_SNAPSHOT_LIMITS, options: { checkDirectoryRealpaths?: boolean } = {}): TreeSnapshot {
  const absoluteRoot = resolve(root);
  const realRoot = realpathSync.native(absoluteRoot);
  const entries: Record<string, EntrySig> = {};
  const anomalies: { path: string; why: string }[] = [];
  let totalBytes = 0;
  let count = 0;
  const stack: string[] = [""];
  while (stack.length > 0) {
    const relDir = stack.pop() as string;
    const absDir = relDir === "" ? absoluteRoot : join(absoluteRoot, relDir);
    let names: string[];
    try {
      names = readdirSync(absDir);
    } catch (error) {
      throw new SnapshotIncompleteError(`cannot list ${relDir || "."}: ${(error as Error).message}`);
    }
    for (const name of names) {
      const rel = relDir === "" ? name : `${relDir}/${name}`;
      const abs = join(absDir, name);
      if (++count > limits.maxEntries) throw new SnapshotIncompleteError(`more than ${limits.maxEntries} entries`);
      let stat;
      try {
        stat = lstatSync(abs);
      } catch (error) {
        throw new SnapshotIncompleteError(`cannot stat ${rel}: ${(error as Error).message}`);
      }
      if (stat.isSymbolicLink()) {
        let target = "";
        try {
          target = readlinkSync(abs);
        } catch (error) {
          throw new SnapshotIncompleteError(`cannot read link ${rel}: ${(error as Error).message}`);
        }
        entries[rel] = { kind: "symlink", target };
      } else if (stat.isDirectory()) {
        entries[rel] = { kind: "dir" };
        if (name === ".git" && relDir === "") continue;
        if (options.checkDirectoryRealpaths !== false) {
          let real: string;
          try {
            real = realpathSync.native(abs);
          } catch (error) {
            throw new SnapshotIncompleteError(`cannot resolve ${rel}: ${(error as Error).message}`);
          }
          const expected = realRoot + sep + rel.split("/").join(sep);
          if (pathKey(real) !== pathKey(expected)) anomalies.push({ path: rel, why: `resolves to ${real}` });
        }
        stack.push(rel);
      } else if (stat.isFile()) {
        totalBytes += stat.size;
        if (totalBytes > limits.maxTotalBytes) throw new SnapshotIncompleteError(`more than ${limits.maxTotalBytes} bytes to hash`);
        try {
          entries[rel] = { kind: "file", size: stat.size, sha256: hashFile(abs, stat.size, limits) };
        } catch (error) {
          if (error instanceof SnapshotIncompleteError) throw error;
          throw new SnapshotIncompleteError(`cannot read ${rel}: ${(error as Error).message}`);
        }
      } else {
        entries[rel] = { kind: "other" };
      }
    }
  }
  return { entries, anomalies, totalBytes };
}

export const treeDigest = (snapshot: TreeSnapshot): string => sha256Hex(canonicalJson({ entries: snapshot.entries, anomalies: snapshot.anomalies }));

export type GitMetadata = {
  /** `file` for a linked worktree (`.git` points elsewhere), `dir` for an ordinary clone. */
  dotGit: "file" | "dir" | "missing";
  gitDir: string;
  commonDir: string;
  /** `git:`/`common:` + path relative to the respective directory, mapped to the file's sha256 or `link:<target>`. */
  files: Record<string, string>;
};

const GIT_DIR_SKIP = new Set(["objects", "worktrees", "index", "modules"]);

function walkGitDir(dir: string, prefix: string, files: Record<string, string>, limits: SnapshotLimits, only?: (rel: string) => boolean): void {
  const stack: string[] = [""];
  while (stack.length > 0) {
    const relDir = stack.pop() as string;
    let names: string[];
    try {
      names = readdirSync(relDir === "" ? dir : join(dir, relDir));
    } catch (error) {
      throw new SnapshotIncompleteError(`cannot list ${prefix}${relDir}: ${(error as Error).message}`);
    }
    for (const name of names) {
      const rel = relDir === "" ? name : `${relDir}/${name}`;
      if (relDir === "" && GIT_DIR_SKIP.has(name)) continue;
      const abs = join(dir, rel.split("/").join(sep));
      let stat;
      try {
        stat = lstatSync(abs);
      } catch (error) {
        throw new SnapshotIncompleteError(`cannot stat ${prefix}${rel}: ${(error as Error).message}`);
      }
      if (stat.isDirectory()) {
        stack.push(rel);
        continue;
      }
      if (only && !only(rel)) continue;
      if (Object.keys(files).length >= limits.maxGitMetadataFiles) throw new SnapshotIncompleteError(`more than ${limits.maxGitMetadataFiles} git metadata files`);
      if (stat.isSymbolicLink()) {
        files[`${prefix}${rel}`] = `link:${readlinkSync(abs)}`;
      } else if (stat.isFile()) {
        files[`${prefix}${rel}`] = sha256Hex(readFileSync(abs));
      } else {
        files[`${prefix}${rel}`] = "other";
      }
    }
  }
}

/**
 * Hashes the git administrative files a worker could abuse: the worktree's own git directory in full (HEAD, config, hooks, info,
 * refs, logs), and, when it is a linked worktree, the shared repository's config, hooks, info and current branch ref. The index
 * is excluded here because git rewrites it for stat refreshes; it is compared by content (`git ls-files -s`) instead.
 */
export function snapshotGitMetadata(worktree: string, limits: SnapshotLimits = DEFAULT_SNAPSHOT_LIMITS): GitMetadata {
  const absolute = resolve(worktree);
  let dotGit: GitMetadata["dotGit"] = "missing";
  try {
    const stat = lstatSync(join(absolute, ".git"));
    dotGit = stat.isDirectory() ? "dir" : "file";
  } catch {
    throw new SnapshotIncompleteError("the worktree has no .git entry");
  }
  const gitDir = resolve(absolute, gitText(absolute, ["rev-parse", "--absolute-git-dir"]).trim());
  const commonRaw = gitText(absolute, ["rev-parse", "--git-common-dir"]).trim();
  const commonDir = resolve(absolute, commonRaw);
  const files: Record<string, string> = {};
  if (dotGit === "file") files["dotgit-file"] = sha256Hex(readFileSync(join(absolute, ".git")));
  walkGitDir(gitDir, "git:", files, limits);
  if (pathKey(commonDir) !== pathKey(gitDir)) {
    const branch = gitText(absolute, ["symbolic-ref", "-q", "HEAD"], { okStatuses: [1] }).trim();
    walkGitDir(commonDir, "common:", files, limits, (rel) => rel === "config" || rel.startsWith("hooks/") || rel.startsWith("info/") || (branch !== "" && rel === branch));
  }
  return { dotGit, gitDir, commonDir, files };
}

/** Which of `paths` git ignores (without consulting the index). Used only to label an added file; never to excuse it. */
export function ignoredAmong(worktree: string, paths: readonly string[]): Set<string> {
  if (paths.length === 0) return new Set();
  const out = git(worktree, ["check-ignore", "--no-index", "-z", "--stdin"], { input: `${paths.join("\0")}\0`, okStatuses: [1] });
  return new Set(out.toString("utf8").split("\0").filter((value) => value !== ""));
}
