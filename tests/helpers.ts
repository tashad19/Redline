import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readLog, type LogRecord } from "../src/engine/log.ts";
import { STAGES } from "../src/engine/types.ts";

export const projectRoot = fileURLToPath(new URL("..", import.meta.url));
export const runsDir = join(projectRoot, "runs");
export const sampleFixture = join(projectRoot, "fixtures", "sample-failed-ci.json");

/** Test runs live in the real runs/ directory (git-ignored) under a `test-` prefix and are removed afterwards. */
export function newRunId(label: string): string {
  return `test-${label}-${randomUUID().slice(0, 8)}`;
}

export function runPath(runId: string, file = ""): string {
  return join(runsDir, runId, file);
}

export function cleanupRun(runId: string): void {
  if (process.env.REDLINE_KEEP_TEST_RUNS === "1") return;
  rmSync(runPath(runId), { recursive: true, force: true });
}

export function logOf(runId: string): LogRecord[] {
  return readLog(runPath(runId, "execution.log.jsonl"));
}

export function checkpointPhase(runId: string): string {
  return (JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8")) as { checkpoint: { phase: string } }).checkpoint.phase;
}

export function stageCounts(records: readonly LogRecord[]): Record<string, { started: number; completed: number }> {
  const counts: Record<string, { started: number; completed: number }> = {};
  for (const stage of STAGES) counts[stage] = { started: 0, completed: 0 };
  for (const record of records) {
    const entry = typeof record.stage === "string" ? counts[record.stage] : undefined;
    if (!entry) continue;
    if (record.event === "stage.started") entry.started += 1;
    if (record.event === "stage.completed") entry.completed += 1;
  }
  return counts;
}

export type CliResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

// The child must never pick up a real model or key from the developer's shell: tests replay recorded replies only.
const ISOLATED_ENV = [
  "REDLINE_INVESTIGATOR_MODEL",
  "REDLINE_INVESTIGATOR_TIMEOUT_MS",
  "OLLAMA_HOST",
  "OLLAMA_API_KEY",
  "REDLINE_OLLAMA_NUM_CTX",
  "REDLINE_OLLAMA_NUM_PREDICT",
  "REDLINE_OLLAMA_TEMPERATURE",
  "REDLINE_OLLAMA_THINK",
  "OMEGA_MODEL_RETRY",
  "GITHUB_TOKEN",
  "GITHUB_REPOSITORY",
  "GITHUB_API_URL",
  "SONAR_TOKEN",
  "SONAR_HOST_URL",
  "SONAR_PROJECT_KEY",
  "REDLINE_GITHUB_POLL_INTERVAL_SECONDS",
  "REDLINE_GITHUB_LOOKBACK_HOURS",
  "REDLINE_GITHUB_MAX_RUNS_PER_POLL",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GROQ_API_KEY"
];

export function startCli(args: string[], env: Record<string, string> = {}): { child: ChildProcess; done: Promise<CliResult> } {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_NO_WARNINGS: "1" };
  for (const name of ISOLATED_ENV) delete childEnv[name];
  const child = spawn(process.execPath, ["src/cli.ts", ...args], {
    cwd: projectRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...childEnv, ...env }
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
  const done = new Promise<CliResult>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

export function runCli(args: string[], env: Record<string, string> = {}): Promise<CliResult> {
  return startCli(args, env).done;
}

export function countEvents(runId: string, event: string): number {
  return logOf(runId).filter((record) => record.event === event).length;
}

export async function waitForLog(runId: string, predicate: (record: LogRecord) => boolean, timeoutMs = 30_000): Promise<LogRecord> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = logOf(runId).find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for a log record in run ${runId}`);
}
