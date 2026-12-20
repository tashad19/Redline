import { ConfigurationError } from "../engine/errors.ts";
import { REPOSITORY_PATTERN } from "../engine/guards.ts";
import { GitHubApiError, GitHubClient, type GitHubClientOptions } from "./client.ts";

export const TOKEN_ENV = "GITHUB_TOKEN";
export const REPOSITORY_ENV = "GITHUB_REPOSITORY";
export const API_URL_ENV = "GITHUB_API_URL";

export type GitHubConfig = { client: GitHubClient; repository: string };

/**
 * Reads the GitHub settings from the environment. The token is never accepted on the command line (it would end up in shell
 * history) and never written anywhere: it lives only inside the client.
 */
export function resolveGitHubConfig(env: Record<string, string | undefined> = process.env, overrides: Partial<GitHubClientOptions> = {}): GitHubConfig {
  const repository = env[REPOSITORY_ENV]?.trim();
  if (!repository) {
    throw new ConfigurationError(`${REPOSITORY_ENV} is not set: set it to the repository to watch, as owner/repository (for example octocat/hello-world)`);
  }
  if (!REPOSITORY_PATTERN.test(repository)) {
    throw new ConfigurationError(`${REPOSITORY_ENV} must look like owner/repository, not "${repository.slice(0, 80)}"`);
  }
  const token = env[TOKEN_ENV]?.trim();
  if (!token) {
    throw new ConfigurationError(`${TOKEN_ENV} is not set: create a fine-grained token with read-only Actions, Pull requests and Contents access (see the README)`);
  }
  const apiUrl = env[API_URL_ENV]?.trim();
  try {
    return { repository, client: new GitHubClient({ token, ...(apiUrl ? { apiUrl } : {}), ...overrides }) };
  } catch (error) {
    if (error instanceof GitHubApiError) throw new ConfigurationError(error.message);
    throw error;
  }
}
