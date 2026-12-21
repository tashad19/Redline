export const MAX_PATH_CHARS = 300;

// Letters, digits and the punctuation real repositories use (including Next.js style `[id]` and `(group)` segments).
// Nothing that could shape a URL (`%`, `?`, `#`), a shell or a Markdown link.
const SEGMENT = /^[A-Za-z0-9._@+~()[\]$ -]+$/;
const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const TEST_DIRECTORY = /(^|\/)(?:__tests__|__mocks__|__fixtures__|tests?|specs?|e2e|fixtures)\//i;
const TEST_FILE = /\.(?:test|spec)\.[^/]+$/i;

/**
 * A repository-relative path that is safe to look up and to put in a URL, or `null`. Paths come from CI logs and repository
 * listings, which are untrusted: an absolute path, a `..` or `.` segment, a backslash, a control character or an odd
 * character is refused rather than repaired.
 */
export function safeRepoPath(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_PATH_CHARS) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(raw) || raw.startsWith("/")) return null;
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === "." || segment === ".." || segment === ".git" || segment !== segment.trim() || !SEGMENT.test(segment)) return null;
  }
  return raw;
}

/**
 * A path as a CI log prints it, as a repository-relative path. Runner workspaces are stripped (`/home/runner/work/repo/repo/`,
 * `D:\a\repo\repo\`, `/github/workspace/`); any other absolute path is not recognised, so it is dropped rather than guessed.
 */
export function repoPathFromLogToken(token: string): string | null {
  const path = token
    .replaceAll("\\", "/")
    .replace(/^(?:\/home\/runner\/work|\/Users\/runner\/work)\/[^/]+\/[^/]+\//, "")
    .replace(/^[A-Za-z]:\/a\/[^/]+\/[^/]+\//, "")
    .replace(/^\/github\/workspace\//, "")
    .replace(/^\.\//, "");
  return safeRepoPath(path);
}

export const isCodePath = (path: string): boolean => CODE.test(path);
export const isTestPath = (path: string): boolean => TEST_DIRECTORY.test(path) || TEST_FILE.test(path);
/** A changed file that can be the implementation behind a failing test: code or JSON data, and not itself a test. */
export const isCandidatePath = (path: string): boolean => (CODE.test(path) || /\.json$/i.test(path)) && !isTestPath(path);
