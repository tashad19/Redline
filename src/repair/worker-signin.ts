import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { containerTirionEnv } from "./container-launch.ts";
import { buildContainerEnv, type WorkerLayout } from "./sandbox.ts";
import { aclGrant, type NativeHelper } from "./winnative.ts";

/**
 * Signs the worker's Tirion home in against the supervisor's gateway, as a SUPERVISOR-side setup step.
 *
 * Why not inside the container: Tirion protects its credential files with a user-only DACL, which an AppContainer (whose access
 * checks also need its package SID) can never satisfy, so the sign-in's atomic rename is denied there. Running it here also
 * keeps the whole worker home free of anything real: it talks only to the gateway (`HTTPS_PROXY` points at the gateway's own
 * loopback port), trusts only the gateway CA, and its HOME/LOCALAPPDATA are the worker's, not the user's.
 *
 * The result is a Tirion credential file that holds only the gateway's placeholders. The container is then given READ access to
 * it, never write: the worker cannot replace its own credential, so the gateway must issue a session token that outlives the run.
 */
export class WorkerSignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerSignInError";
  }
}

export type SignInInput = {
  helper: NativeHelper;
  layout: WorkerLayout;
  tirionExe: string;
  settingsFile: string;
  caBundle: string;
  domain: string;
  /** The gateway's loopback port. */
  gatewayPort: number;
  /** Defaults to `<home>/tirion`. */
  tirionHome?: string;
  /** Whether to give the worker's container read access to the resulting credential tree. Defaults to true. */
  grantContainer?: boolean;
  timeoutMs?: number;
};

export type SignInResult = { exitCode: number | null; output: string; credentialFiles: string[] };

function listFiles(dir: string, depth = 0): string[] {
  if (!existsSync(dir) || depth > 5) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...listFiles(path, depth + 1));
    else out.push(path);
  }
  return out;
}

function listDirs(dir: string, depth = 0): string[] {
  if (!existsSync(dir) || depth > 5) return [];
  const out = [dir];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...listDirs(path, depth + 1));
  }
  return out;
}

export async function signInWorkerHome(input: SignInInput): Promise<SignInResult> {
  const proxy = `http://127.0.0.1:${input.gatewayPort}`;
  // The same minimal environment a container worker gets, plus the gateway proxy. No credential-bearing variable can pass.
  const tirionHome = input.tirionHome ?? join(input.layout.homeDir, "tirion");
  const env: Record<string, string> = {
    ...buildContainerEnv(input.layout, containerTirionEnv(input.layout, { settingsFile: input.settingsFile, caBundle: input.caBundle, tirionHome })),
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    https_proxy: proxy,
    http_proxy: proxy,
    NO_PROXY: "",
    no_proxy: ""
  };
  const child = spawn(input.tirionExe, ["auth", "login", "github_copilot", "--enterprise-domain", input.domain, "--no-browser", "--skip-policy"], { env, cwd: input.layout.homeDir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  const timer = setTimeout(() => child.kill(), input.timeoutMs ?? 120_000);
  const exitCode: number | null = await new Promise((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  const authRoot = join(tirionHome, "auth");
  if (exitCode !== 0) throw new WorkerSignInError(`the sign-in against the gateway failed (exit ${String(exitCode)}): ${output.slice(-600)}`);
  const files = listFiles(authRoot);
  if (input.grantContainer === false) return { exitCode, output, credentialFiles: files };
  // Give the container read-only access to everything Tirion wrote under auth/: directories to traverse, files to read.
  for (const dir of listDirs(authRoot)) aclGrant(input.helper, dir, input.layout.containerSid, "read");
  for (const file of files) aclGrant(input.helper, file, input.layout.containerSid, "read");
  return { exitCode, output, credentialFiles: files };
}
