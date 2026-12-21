import type { GitHubClient } from "../github/client.ts";
import { GitHubApiError } from "../github/client.ts";
import { safeRepoPath } from "./paths.ts";
import { RepositoryReadError, type RepositoryReader, type SourceFile } from "./types.ts";

/** GitHub serves file bodies inline up to 1 MB; anything near the parse limit is far below that. */
const MAX_INLINE_BYTES = 400_000;
const SHA = /^[0-9a-f]{7,64}$/i;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads one repository at one commit through the GitHub REST API: a file list (`git/trees`) and file bodies (`contents`).
 * It issues GET requests only, and uses the token's existing read access (Contents: Read-only). Nothing is written, and the
 * file text is handed to the import scanner and then dropped: it is never stored in a checkpoint or sent to a model.
 */
export class GitHubRepositoryReader implements RepositoryReader {
  readonly #client: GitHubClient;
  readonly #base: string;

  constructor(client: GitHubClient, repository: string) {
    const [owner, repo] = repository.split("/") as [string, string];
    this.#client = client;
    this.#base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  }

  async listFiles(commitSha: string): Promise<{ paths: string[]; complete: boolean }> {
    if (!SHA.test(commitSha)) throw new RepositoryReadError("service", "BAD_COMMIT", "the commit id is not a hexadecimal SHA");
    let body: unknown;
    try {
      body = await this.#client.getJson(`${this.#base}/git/trees/${commitSha}`, { recursive: "1" });
    } catch (error) {
      throw this.#serviceError(error);
    }
    if (!isObject(body) || !Array.isArray(body.tree)) throw new RepositoryReadError("service", "GITHUB_BAD_RESPONSE", "GitHub's file list has no tree");
    const paths: string[] = [];
    for (const entry of body.tree) {
      if (isObject(entry) && entry.type === "blob") {
        const path = safeRepoPath(entry.path);
        if (path !== null) paths.push(path);
      }
    }
    return { paths, complete: body.truncated !== true };
  }

  async readFile(path: string, commitSha: string): Promise<SourceFile | null> {
    const safe = safeRepoPath(path);
    if (safe === null) throw new RepositoryReadError("file", "UNSAFE_PATH", "the path is not a safe repository path");
    let body: unknown;
    try {
      body = await this.#client.getJson(`${this.#base}/contents/${safe.split("/").map(encodeURIComponent).join("/")}`, { ref: commitSha });
    } catch (error) {
      if (error instanceof GitHubApiError && (error.code === "GITHUB_NOT_FOUND" || error.code === "GITHUB_GONE")) return null;
      throw this.#serviceError(error);
    }
    if (!isObject(body) || body.type !== "file") return null;
    if (typeof body.size === "number" && body.size > MAX_INLINE_BYTES) throw new RepositoryReadError("file", "FILE_TOO_LARGE", "the file is too large to scan");
    if (body.encoding !== "base64" || typeof body.content !== "string") throw new RepositoryReadError("file", "FILE_NOT_INLINE", "GitHub did not return the file's content inline");
    const text = Buffer.from(body.content.replace(/\s+/g, ""), "base64").toString("utf8");
    return { text, blobSha: typeof body.sha === "string" && /^[0-9a-f]{40,64}$/i.test(body.sha) ? body.sha : null };
  }

  #serviceError(error: unknown): RepositoryReadError {
    if (error instanceof GitHubApiError) return new RepositoryReadError("service", error.code, error.message);
    return new RepositoryReadError("service", "GITHUB_BAD_RESPONSE", error instanceof Error ? error.message : String(error));
  }
}
