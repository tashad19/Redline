import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { RunHistory } from "./types.ts";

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
  return { processes, resumes, reexecutedStages, investigatorModelCalls };
}
