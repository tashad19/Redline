import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { InvestigatorHistory, RunHistory } from "./types.ts";

export type LogRecord = {
  ts: string;
  pid: number;
  runId: string;
  event: string;
  [key: string]: unknown;
};

/** Append-only JSON Lines execution log; one synchronous write per record so a kill loses at most the record in flight. */
export class ExecutionLog {
  readonly path: string;
  readonly #runId: string;

  constructor(path: string, runId: string) {
    this.path = path;
    this.#runId = runId;
  }

  write(event: string, data: Record<string, unknown> = {}): void {
    const record: LogRecord = { ts: new Date().toISOString(), pid: process.pid, runId: this.#runId, event, ...data };
    appendFileSync(this.path, `${JSON.stringify(record)}\n`);
  }

  read(): LogRecord[] {
    return readLog(this.path);
  }
}

export function readLog(path: string): LogRecord[] {
  if (!existsSync(path)) return [];
  const records: LogRecord[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      records.push(JSON.parse(line) as LogRecord);
    } catch {
      // A process killed mid-append can leave a torn final line; it carries no information.
    }
  }
  return records;
}

function tally(causes: readonly string[]): { cause: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const cause of causes) counts.set(cause, (counts.get(cause) ?? 0) + 1);
  return [...counts.entries()].map(([cause, count]) => ({ cause, count })).sort((a, b) => b.count - a.count || a.cause.localeCompare(b.cause));
}

const whole = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

/** Adds a field over every record; one that did not report it makes the sum unknown rather than low. */
function sumField(records: readonly LogRecord[], field: string): number | null {
  if (records.length === 0) return null;
  let sum = 0;
  for (const record of records) {
    const value = whole(record[field]);
    if (value === null) return null;
    sum += value;
  }
  return sum;
}

export function summarizeHistory(records: readonly LogRecord[]): RunHistory {
  const started = new Map<string, number>();
  const completed = new Map<string, number>();
  let processes = 0;
  let resumes = 0;
  let investigatorModelCalls = 0;
  for (const record of records) {
    if (record.event === "process.started") {
      processes += 1;
      if (record.mode === "resumed") resumes += 1;
    }
    if (record.event === "investigator.model_response" || record.event === "investigator.model_failure") investigatorModelCalls += 1;
    const stage = typeof record.stage === "string" ? record.stage : null;
    if (stage === null) continue;
    if (record.event === "stage.started") started.set(stage, (started.get(stage) ?? 0) + 1);
    if (record.event === "stage.completed") completed.set(stage, (completed.get(stage) ?? 0) + 1);
  }
  const reexecutedStages = [...started.entries()]
    .filter(([stage, count]) => count > (completed.get(stage) ?? 0) && count > 1)
    .map(([stage]) => stage);

  // The investigator's cost, counted at each layer: workflow attempts, model turns, and the HTTP requests inside them.
  const requests = records.filter((record) => record.event === "investigator.provider_request");
  const failedRequests = requests.filter((record) => record.outcome === "failed");
  const responses = records.filter((record) => record.event === "investigator.model_response");
  const failedAttempts = records.filter((record) => record.event === "stage.failed" && record.stage === "investigate_failure");
  const investigator: InvestigatorHistory = {
    workflowAttempts: started.get("investigate_failure") ?? 0,
    failedAttempts: failedAttempts.length,
    modelTurns: investigatorModelCalls,
    providerRequests: requests.length > 0 ? requests.length : null,
    failedProviderRequests: requests.length > 0 ? failedRequests.length : null,
    providerRetries: requests.length > 0 ? requests.filter((record) => whole(record.retryOf) !== null).length : null,
    modelLatencyMs: requests.length > 0 ? requests.reduce((sum, record) => sum + (whole(record.totalMs) ?? 0), 0) : null,
    inputTokens: sumField(responses, "inputTokens"),
    outputTokens: sumField(responses, "outputTokens"),
    failedRequestsByCause: tally(failedRequests.map((record) => String(record.failureCategory ?? "unknown"))),
    failedAttemptsByCause: tally(records.filter((record) => record.event === "investigator.attempt_failed").map((record) => String(record.category ?? "unknown")))
  };
  return { processes, resumes, reexecutedStages, investigatorModelCalls, investigator };
}
