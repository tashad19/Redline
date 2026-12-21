import { isAbsolute, relative, resolve, sep } from "node:path";

/** Windows and macOS file systems compare names without regard to case, so every path comparison goes through `pathKey`. */
export const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

export function pathKey(path: string): string {
  return CASE_INSENSITIVE_FS ? path.toLowerCase() : path;
}

export class PathPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathPolicyError";
  }
}

const SEGMENT_CHARS = /^[A-Za-z0-9_.@+-][A-Za-z0-9_.@+ -]*$/;

/**
 * A repository-relative path in the one spelling Redline accepts: forward slashes, no traversal, no drive or stream syntax,
 * no globs, ASCII only (so look-alike characters cannot stand in for a protected name), and never inside `.git`.
 * Anything else throws: an authorized path is never "fixed up".
 */
export function normalizeRepoPath(input: string): string {
  if (typeof input !== "string" || input.length === 0) throw new PathPolicyError("path is empty");
  if (input.length > 240) throw new PathPolicyError(`path is too long: ${input.slice(0, 40)}…`);
  if (input.includes("\\")) throw new PathPolicyError(`"${input}" uses a backslash; use forward slashes`);
  if (input.startsWith("/") || input.startsWith("~") || /^[A-Za-z]:/.test(input)) throw new PathPolicyError(`"${input}" is not repository-relative`);
  if (input.includes(":")) throw new PathPolicyError(`"${input}" contains ":" (drive or alternate-stream syntax)`);
  if (/[*?[\]{}]/.test(input)) throw new PathPolicyError(`"${input}" contains a glob character; scope is exact files only`);
  const segments = input.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") throw new PathPolicyError(`"${input}" has an empty, "." or ".." segment`);
    if (/[. ]$/.test(segment)) throw new PathPolicyError(`"${input}" has a segment ending in "." or a space (Windows aliases it)`);
    if (!SEGMENT_CHARS.test(segment)) throw new PathPolicyError(`"${input}" has a segment with an unsupported character`);
    if (segment.toLowerCase() === ".git") throw new PathPolicyError(`"${input}" is inside .git`);
  }
  return input;
}

/** Whether `candidate` is `root` or lies below it, lexically. Symlinks are the caller's concern (see the snapshot's realpath check). */
export function isInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  if (rel === "") return true;
  return !rel.startsWith("..") && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

export const toPosix = (path: string): string => path.split(sep).join("/");

export function assertAbsolute(label: string, path: string): void {
  if (typeof path !== "string" || !isAbsolute(path)) throw new PathPolicyError(`${label} must be an absolute path, got "${String(path)}"`);
}

export function assertOutside(label: string, path: string, worktree: string): void {
  assertAbsolute(label, path);
  if (isInside(worktree, path)) throw new PathPolicyError(`${label} (${path}) must be outside the worktree (${worktree})`);
}
