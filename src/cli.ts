import { join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { CheckpointError, describeError } from "./engine/errors.ts";
import { STAGES, type StageName } from "./engine/types.ts";
import type { StageHooks } from "./engine/workflow.ts";

const EXIT = { ok: 0, usage: 2, workflowFailed: 3, unexpected: 4 } as const;

const USAGE = `Redline engine spike

Usage: node src/cli.ts [options]

  --run-id <id>          Run identifier (default: a new timestamped id). Re-running an existing id resumes it.
  --runs-dir <dir>       Where run state and logs live (default: <project>/runs).
  --fixture <file>       Failed-CI fixture to load (default: fixtures/sample-failed-ci.json).
  --crash-during <stage> Simulate a hard crash: this process SIGKILLs itself inside <stage>.
  --hang-during <stage>  Simulate a stuck stage: block inside <stage> until killed externally.
  --help                 Show this help.

Stages: ${STAGES.join(", ")}
Exit codes: 0 ok, 2 usage error, 3 workflow failed (re-run to resume), 4 unexpected error.`;

function stageArg(value: string | undefined, flag: string): StageName | undefined {
  if (value === undefined) return undefined;
  if (!(STAGES as readonly string[]).includes(value)) {
    throw new UsageError(`${flag} must be one of: ${STAGES.join(", ")}`);
  }
  return value as StageName;
}

class UsageError extends Error {}

function defaultRunId(): string {
  return `spike-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-")}`;
}

async function main(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        "run-id": { type: "string" },
        "runs-dir": { type: "string" },
        fixture: { type: "string" },
        "crash-during": { type: "string" },
        "hang-during": { type: "string" },
        help: { type: "boolean", short: "h" }
      },
      strict: true
    }));
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    return EXIT.usage;
  }
  if (values.help) {
    console.log(USAGE);
    return EXIT.ok;
  }

  let hooks: StageHooks | undefined;
  try {
    const crash = stageArg(values["crash-during"], "--crash-during");
    const hang = stageArg(values["hang-during"], "--hang-during");
    if (crash !== undefined && hang !== undefined) throw new UsageError("use only one of --crash-during and --hang-during");
    if (crash !== undefined) hooks = { interrupt: { stage: crash, mode: "kill" } };
    if (hang !== undefined) hooks = { interrupt: { stage: hang, mode: "hang" } };
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n\n${USAGE}`);
      return EXIT.usage;
    }
    throw error;
  }

  const projectRoot = fileURLToPath(new URL("..", import.meta.url));
  const runId = values["run-id"] ?? defaultRunId();
  try {
    // Loaded lazily: the Omega runtime is large, and usage errors should not pay for it.
    const { runOrResume } = await import("./engine/run.ts");
    const result = await runOrResume({
      runId,
      runsDir: values["runs-dir"] ?? join(projectRoot, "runs"),
      fixturePath: values.fixture ?? join(projectRoot, "fixtures", "sample-failed-ci.json"),
      ...(hooks ? { hooks } : {})
    });
    console.log(`run id:   ${result.runId}`);
    console.log(`run dir:  ${result.runDir}`);
    if (result.mode === "already-complete") {
      console.log("mode:     already complete (no stage executed)");
    } else if (result.resumedFrom) {
      console.log(
        `mode:     resumed from ${result.resumedFrom.phase} checkpoint; completed [${result.resumedFrom.completed.join(", ")}], next [${result.resumedFrom.next.join(", ")}]`
      );
    } else {
      console.log("mode:     fresh run");
    }
    if (result.status !== "succeeded") {
      console.error(`status:   ${result.status}\nerror:    ${result.error ?? "unknown"}\nRe-run with --run-id ${result.runId} to resume from the failed stage.`);
      return EXIT.workflowFailed;
    }
    console.log(`status:   succeeded\noutcome:  ${result.report?.outcome}\nreport:   ${result.report?.markdownPath}`);
    return EXIT.ok;
  } catch (error) {
    const { message, code } = describeError(error);
    console.error(`${error instanceof CheckpointError ? "state error" : "unexpected error"}${code ? ` (${code})` : ""}: ${message}`);
    return EXIT.unexpected;
  }
}

process.exitCode = await main();
