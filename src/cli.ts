import { join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { CheckpointError, ConfigurationError, describeError } from "./engine/errors.ts";
import { STAGES, type StageName } from "./engine/types.ts";
import type { StageHooks } from "./engine/workflow.ts";

const EXIT = { ok: 0, usage: 2, workflowFailed: 3, unexpected: 4 } as const;

const USAGE = `Redline engine spike (with the Failure Investigator agent)

Usage: node src/cli.ts [options]

Model (the investigator needs one; there is no default):
  --model <vendor:model>        Live model, e.g. openai:gpt-4o-mini. The key comes from the vendor's env var
                                (OPENAI_API_KEY, ANTHROPIC_API_KEY, ...). Also settable with REDLINE_INVESTIGATOR_MODEL.
  --model-script <file>         Replay recorded replies instead of calling a model (tests and key-free demos).
  --investigator-timeout-ms <n> Deadline for one investigation attempt (default 60000, or REDLINE_INVESTIGATOR_TIMEOUT_MS).

Run:
  --run-id <id>                 Run identifier (default: a new timestamped id). Re-running an existing id resumes it.
  --runs-dir <dir>              Where run state and logs live (default: <project>/runs).
  --fixture <file>              Failed-CI fixture to load (default: fixtures/sample-failed-ci.json).

Interruption simulation:
  --crash-during <stage>        This process SIGKILLs itself at the start of <stage>.
  --crash-after <stage>         This process SIGKILLs itself after <stage>'s work finished but before its checkpoint,
                                so that work (for example a model reply) is lost.
  --hang-during <stage>         Block inside <stage> until killed externally.

  --help                        Show this help.

Stages: ${STAGES.join(", ")}
Exit codes: 0 ok, 2 usage or configuration error, 3 workflow failed (re-run to resume), 4 unexpected error.`;

class UsageError extends Error {}

function stageArg(value: string | undefined, flag: string): StageName | undefined {
  if (value === undefined) return undefined;
  if (!(STAGES as readonly string[]).includes(value)) {
    throw new UsageError(`${flag} must be one of: ${STAGES.join(", ")}`);
  }
  return value as StageName;
}

function hooksFrom(values: Record<string, string | boolean | undefined>): StageHooks | undefined {
  const requested = [
    ["--crash-during", stageArg(values["crash-during"] as string | undefined, "--crash-during"), "kill", "start"],
    ["--crash-after", stageArg(values["crash-after"] as string | undefined, "--crash-after"), "kill", "end"],
    ["--hang-during", stageArg(values["hang-during"] as string | undefined, "--hang-during"), "hang", "start"]
  ] as const;
  const active = requested.filter(([, stage]) => stage !== undefined);
  if (active.length > 1) throw new UsageError("use only one of --crash-during, --crash-after and --hang-during");
  const [first] = active;
  if (first === undefined || first[1] === undefined) return undefined;
  return { interrupt: { stage: first[1], mode: first[2], point: first[3] } };
}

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
        model: { type: "string" },
        "model-script": { type: "string" },
        "investigator-timeout-ms": { type: "string" },
        "crash-during": { type: "string" },
        "crash-after": { type: "string" },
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
    hooks = hooksFrom(values);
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
    const { resolveInvestigatorSettings } = await import("./engine/investigator/model.ts");
    const investigator = await resolveInvestigatorSettings({
      model: values.model,
      modelScript: values["model-script"],
      timeoutMs: values["investigator-timeout-ms"] === undefined ? undefined : Number(values["investigator-timeout-ms"])
    });
    const { runOrResume } = await import("./engine/run.ts");
    const result = await runOrResume({
      runId,
      runsDir: values["runs-dir"] ?? join(projectRoot, "runs"),
      fixturePath: values.fixture ?? join(projectRoot, "fixtures", "sample-failed-ci.json"),
      investigator,
      ...(hooks ? { hooks } : {})
    });
    console.log(`run id:   ${result.runId}`);
    console.log(`run dir:  ${result.runDir}`);
    console.log(`model:    ${investigator.model.label}${investigator.model.kind === "scripted" ? " (recorded replies, not a live model)" : ""}`);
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
    if (error instanceof ConfigurationError) {
      console.error(`configuration error: ${error.message}`);
      return EXIT.usage;
    }
    const { message, code } = describeError(error);
    console.error(`${error instanceof CheckpointError ? "state error" : "unexpected error"}${code ? ` (${code})` : ""}: ${message}`);
    return EXIT.unexpected;
  }
}

process.exitCode = await main();
