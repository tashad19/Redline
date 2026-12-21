import { ConfigurationError } from "../engine/errors.ts";
import { SonarApiError, SonarClient, type SonarClientOptions } from "./client.ts";
import type { SonarContext } from "./intel.ts";

export const SONAR_TOKEN_ENV = "SONAR_TOKEN";
export const SONAR_HOST_ENV = "SONAR_HOST_URL";
export const SONAR_PROJECT_ENV = "SONAR_PROJECT_KEY";

/** SonarQube project keys use letters, digits and - _ . : only; the pattern also keeps a value from shaping a request. */
const PROJECT_KEY = /^[A-Za-z0-9_.:-]{1,400}$/;
/** The Web API v2 hosts do not serve the v1 endpoints Redline reads. */
const V2_HOSTS = new Set(["api.sonarcloud.io", "api.sonarqube.us", "api.sonarqube.au"]);

/**
 * Reads the SonarQube settings from the environment. With neither SONAR_TOKEN nor SONAR_PROJECT_KEY set, SonarQube is simply
 * not configured (`undefined`). With only one of them, the setup is half done, which is reported instead of ignored.
 * The token is read only from the environment, never logged, and lives only inside the client.
 */
export function resolveSonarConfig(env: Record<string, string | undefined> = process.env, overrides: Partial<SonarClientOptions> = {}): SonarContext | undefined {
  const token = env[SONAR_TOKEN_ENV]?.trim();
  const projectKey = env[SONAR_PROJECT_ENV]?.trim();
  if (!token && !projectKey) return undefined;
  if (!token) throw new ConfigurationError(`${SONAR_TOKEN_ENV} is not set, but ${SONAR_PROJECT_ENV} is: create a SonarQube Cloud token with Browse permission on the project`);
  if (!projectKey) throw new ConfigurationError(`${SONAR_PROJECT_ENV} is not set, but ${SONAR_TOKEN_ENV} is: set it to the SonarQube project key (for example owner_repository)`);
  if (!PROJECT_KEY.test(projectKey)) throw new ConfigurationError(`${SONAR_PROJECT_ENV} may contain only letters, digits and - _ . :`);
  const host = env[SONAR_HOST_ENV]?.trim();
  if (host) {
    let hostname = "";
    try {
      hostname = new URL(host).hostname;
    } catch {
      // The client reports an invalid URL below.
    }
    if (V2_HOSTS.has(hostname)) {
      throw new ConfigurationError(`${SONAR_HOST_ENV} names a Web API v2 host; use the v1 host for your region (https://sonarcloud.io, https://sonarqube.us or https://sonarqube.au)`);
    }
  }
  try {
    return { projectKey, client: new SonarClient({ token, ...(host ? { host } : {}), ...overrides }) };
  } catch (error) {
    if (error instanceof SonarApiError) throw new ConfigurationError(error.message);
    throw error;
  }
}
