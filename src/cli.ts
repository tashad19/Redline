import { join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { CheckpointError, ConfigurationError, describeError } from "./engine/errors.ts";
import { describeInvestigatorProgress } from "./engine/investigator/progress.ts";
import { runDirectory } from "./engine/run-path.ts";
import { PathBoundaryError, pathWithin } from "./engine/safe-path.ts";
import { STAGES, type StageName } from "./engine/types.ts";
import { loadCheckpoint } from "./engine/checkpoint-store.ts";
import type { StageHooks } from "./engine/workflow.ts";
import {
  authorizeVerifiedRepairHandoff,
  createRepairHandoffFromCheckpoint,
  persistVerifiedRepairHandoff,
  repairHandoffPath,
  RepairHandoffError
} from "./repair/handoff.ts";
import { AuthorizationError } from "./repair/policy.ts";
import { RepairUsageError, runRepairCommand } from "./repair/cli.ts";
import { DirectRepairError } from "./repair/direct-run.ts";
import { ReviewError } from "./repair/review.ts";

const EXIT = { ok: 0, usage: 2, workflowFailed: 3, unexpected: 4 } as const;

const USAGE = `Redline engine spike (with the Failure Investigator agent)

Usage: node src/cli.ts [options]

Model (the investigator needs one; there is no default):
  --model <vendor:model>        Live model, e.g. ollama:qwen3:4b or openai:gpt-4o-mini.
                                Also settable with REDLINE_INVESTIGATOR_MODEL. Hosted providers may require a key.
  Ollama: OLLAMA_HOST           Server root (default http://localhost:11434); local Ollama needs no API key.
                                Omega uses the native /api/chat endpoint, not /v1.
          REDLINE_OLLAMA_NUM_CTX       Context tokens (default 8192; 2048-32768).
          REDLINE_OLLAMA_NUM_PREDICT   Output tokens (default 1024; 128-4096).
          REDLINE_OLLAMA_TEMPERATURE   Sampling temperature (default 0.1; 0-2).
          REDLINE_OLLAMA_THINK         Thinking mode (default false; true or false).
          REDLINE_OLLAMA_FIRST_BYTE_TIMEOUT_MS  Longest wait for a model's first byte per request (default 300000;
                                       1000-1800000). A cold prompt on a laptop CPU can need minutes; keep
                                       --investigator-timeout-ms (max 600000) above it.
  --model-script <file>         Replay recorded replies instead of calling a model (tests and key-free demos).
  --investigator-timeout-ms <n> Deadline for one investigation attempt (default 60000, or REDLINE_INVESTIGATOR_TIMEOUT_MS).

Run (sample fixture, the default):
  --run-id <id>                 Run identifier (default: a new timestamped id). Re-running an existing id resumes it.
  --runs-dir <dir>              Where run state and logs live (within the project; default: <project>/runs).
  --fixture <file>              Failed-CI fixture to load (default: fixtures/sample-failed-ci.json).

GitHub (read-only): investigate real failed workflow runs of GITHUB_REPOSITORY, using the model options above.
  --github                      Poll once: investigate every new failed run, then exit. Needs GITHUB_TOKEN and
                                GITHUB_REPOSITORY (owner/repository); GITHUB_API_URL is optional.
  --watch                       With --github: keep polling until Ctrl+C. Safe to kill and restart: nothing is investigated twice.
  --github-run <id>             With --github: investigate one specific workflow run (its newest attempt) and exit.
  --poll-interval-seconds <n>   Seconds between polls with --watch (10-3600, default 300, or REDLINE_GITHUB_POLL_INTERVAL_SECONDS).
  --lookback-hours <n>          How far back to look for failed runs (1-168, default 24, or REDLINE_GITHUB_LOOKBACK_HOURS).
  --max-runs-per-poll <n>       New failures investigated per poll (1-50, default 5, or REDLINE_GITHUB_MAX_RUNS_PER_POLL).
                                Run ids are derived from the workflow run, so --run-id and --fixture do not apply.
                                State (ledger, watcher log, one run directory per failure) is under --runs-dir.

Night Digest (local, read-only inputs):
  --night-digest --runs-dir <dir>   Summarize an existing session into <dir>/night-digest.html without launching a model or worker.

Repair authorization (local files only; no worker is launched):
  --export-repair-handoff           Export a verified handoff from a finished run checkpoint; requires --run-id.
  --authorize-repair <digest>       Record authorization for the exact full plan digest; requires --run-id.
                                  This records approval only. Tirion execution is not implemented by this command.

Repair run (launches the real Tirion CLI on a disposable clone; needs a handoff and an authorization recorded above):
  --run-repair                      Clone the failing commit, reproduce the failure, run Tirion (pinned provider/model), capture its
                                  diff, run lint/typecheck/test, and write the proposal. Needs --run-id. Never commits, pushes or merges.
  --repo-path <dir>                 Local clone of the failing repository (default: ../<repository name>). Only read.
  --tirion-path <file>              Tirion executable (default: REDLINE_TIRION_PATH, else tirion on PATH).
  --tirion-user-settings <file>     Tirion user settings holding the provider credential reference (default: Tirion's own location).
  --repair-deadline-seconds <n>     Worker deadline (30-3600, default 900).
  --review-repair                   Serve the latest proposal on 127.0.0.1 with approve and reject buttons. Needs --run-id.
  --decide-repair <approved|rejected>  Record the human decision without a browser (--note <text> optional). Needs --run-id.

SonarQube Cloud (read-only, GitHub mode only; sample fixtures are never looked up):
  SONAR_TOKEN                   Token with Browse permission on the project. Environment only; never logged.
  SONAR_PROJECT_KEY             Project key, e.g. tashad19_dispatch-api. Set with SONAR_TOKEN, or leave both unset.
  SONAR_HOST_URL                Web API v1 host (default https://sonarcloud.io; https://sonarqube.us, https://sonarqube.au).
                                Without Sonar settings the morning report says SonarQube was not consulted.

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
  const timestamp = new Date().toISOString();
  return `spike-${timestamp.slice(0, timestamp.indexOf(".")).replace(/[-:]/g, "").replace("T", "-")}`;
}

function printInvestigatorProgress(event: string, data?: Record<string, unknown>): void {
  for (const line of describeInvestigatorProgress(event, data)) console.log(`[investigator] ${line}`);
}

/** The GitHub options only make sense together, and GitHub mode derives its own run ids and has no fixture. */
function githubFlagsCheck(values: Record<string, string | boolean | undefined>): void {
  if (!values.github) {
    for (const flag of ["watch", "github-run", "poll-interval-seconds", "lookback-hours", "max-runs-per-poll"]) {
      if (values[flag] !== undefined) throw new UsageError(`--${flag} needs --github`);
    }
    return;
  }
  for (const flag of ["run-id", "fixture"]) {
    if (values[flag] !== undefined) throw new UsageError(`--${flag} does not apply with --github (run ids come from the workflow run)`);
  }
  if (values.watch && values["github-run"] !== undefined) throw new UsageError("use either --watch or --github-run, not both");
}

async function main(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        "run-id": { type: "string" },
        "runs-dir": { type: "string" },
        "night-digest": { type: "boolean" },
        fixture: { type: "string" },
        github: { type: "boolean" },
        watch: { type: "boolean" },
        "github-run": { type: "string" },
        "export-repair-handoff": { type: "boolean" },
        "authorize-repair": { type: "string" },
        "run-repair": { type: "boolean" },
        "review-repair": { type: "boolean" },
        "decide-repair": { type: "string" },
        "repo-path": { type: "string" },
        "tirion-path": { type: "string" },
        "tirion-user-settings": { type: "string" },
        "repair-deadline-seconds": { type: "string" },
        note: { type: "string" },
        port: { type: "string" },
        "poll-interval-seconds": { type: "string" },
        "lookback-hours": { type: "string" },
        "max-runs-per-poll": { type: "string" },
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
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const messages: Record<string, string> = {
      ERR_PARSE_ARGS_UNKNOWN_OPTION: "unknown option",
      ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL: "unexpected positional argument",
      ERR_PARSE_ARGS_INVALID_OPTION_VALUE: "invalid or missing option value"
    };
    if (typeof code !== "string" || !Object.hasOwn(messages, code)) throw error;
    console.error(`${messages[code]}\n\n${USAGE}`);
    return EXIT.usage;
  }
  if (values.help) {
    console.log(USAGE);
    return EXIT.ok;
  }

  const projectRoot = fileURLToPath(new URL("..", import.meta.url));
  let runsDir: string;
  try {
    runsDir = pathWithin(projectRoot, values["runs-dir"] ?? join(projectRoot, "runs"));
  } catch (error) {
    if (!(error instanceof PathBoundaryError)) throw error;
    console.error(`configuration error: ${error.message}`);
    return EXIT.usage;
  }

  if (values["night-digest"]) {
    if (values["runs-dir"] === undefined) {
      console.error("--night-digest requires --runs-dir <directory>");
      return EXIT.usage;
    }
    const incompatible = Object.keys(values).find((key) => key !== "night-digest" && key !== "runs-dir" && values[key as keyof typeof values] !== undefined);
    if (incompatible !== undefined) {
      console.error(`--${incompatible} cannot be used with --night-digest`);
      return EXIT.usage;
    }
    try {
      const { writeNightDigest } = await import("./digest/index.ts");
      const output = writeNightDigest(runsDir);
      console.log(`Night Digest: ${output}`);
      return EXIT.ok;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") console.error("Night Digest: the runs directory does not exist.");
      else console.error("Night Digest could not read the selected directory or safely write its output.");
      return EXIT.usage;
    }
  }

  const repairing = values["run-repair"] === true || values["review-repair"] === true || values["decide-repair"] !== undefined;
  if (repairing) {
    try {
      if ([values["run-repair"] === true, values["review-repair"] === true, values["decide-repair"] !== undefined].filter(Boolean).length !== 1) {
        throw new UsageError("use exactly one of --run-repair, --review-repair and --decide-repair");
      }
      if (values["run-id"] === undefined) throw new UsageError("repair commands require --run-id");
      for (const flag of ["github", "watch", "github-run", "fixture", "model", "model-script", "investigator-timeout-ms", "crash-during", "crash-after", "hang-during", "export-repair-handoff", "authorize-repair"] as const) {
        if (values[flag] !== undefined) throw new UsageError(`--${flag} cannot be used with a repair command`);
      }
      const runDir = runDirectory(runsDir, values["run-id"]);
      return await runRepairCommand(values, runDir, projectRoot, EXIT);
    } catch (error) {
      if (error instanceof UsageError || error instanceof RepairUsageError) {
        console.error(`${error.message}\n\n${USAGE}`);
        return EXIT.usage;
      }
      if (error instanceof RepairHandoffError || error instanceof AuthorizationError || error instanceof DirectRepairError || error instanceof ReviewError) {
        console.error(`repair error: ${error.message}`);
        return EXIT.usage;
      }
      const { message: described, code } = describeError(error);
      console.error(`repair command error${code ? ` (${code})` : ""}: ${described}`);
      return EXIT.unexpected;
    }
  }

  const exportingHandoff = values["export-repair-handoff"] === true;
  const authorizingRepair = values["authorize-repair"] !== undefined;
  if (exportingHandoff || authorizingRepair) {
    try {
      if (exportingHandoff && authorizingRepair) throw new UsageError("use either --export-repair-handoff or --authorize-repair, not both");
      if (values["run-id"] === undefined) throw new UsageError("repair handoff commands require --run-id");
      for (const flag of ["github", "watch", "github-run", "fixture", "model", "model-script", "investigator-timeout-ms", "crash-during", "crash-after", "hang-during"] as const) {
        if (values[flag] !== undefined) throw new UsageError(`--${flag} cannot be used with a repair handoff command`);
      }

      const runId = values["run-id"];
      const runDir = runDirectory(runsDir, runId);
      const saved = loadCheckpoint(runDir, runId);
      if (saved === undefined) throw new RepairHandoffError(`run "${runId}" has no workflow checkpoint`);
      const handoffPath = repairHandoffPath(runDir);

      if (exportingHandoff) {
        const candidate = createRepairHandoffFromCheckpoint(runId, saved.checkpoint);
        if (candidate === null) throw new RepairHandoffError("repair handoffs are only created for real GitHub failures, not fixtures");
        const handoff = persistVerifiedRepairHandoff(handoffPath, candidate);
        console.log(`verified handoff: ${handoffPath}`);
        console.log(`plan digest:      ${handoff.planDigest}`);
        console.log(`eligibility:      ${handoff.eligibilityProblems.length === 0 ? "eligible" : "blocked"}`);
        for (const reason of handoff.eligibilityProblems) console.log(`blocked:           ${reason}`);
        console.log("worker:            not launched");
        return EXIT.ok;
      }

      const authorization = authorizeVerifiedRepairHandoff(handoffPath, values["authorize-repair"]);
      console.log(`authorization:    ${authorization.path}${authorization.alreadyAuthorized ? " (already recorded)" : ""}`);
      console.log(`plan digest:      ${authorization.record.planDigest}`);
      console.log("worker:            not launched");
      return EXIT.ok;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof UsageError) {
        console.error(`${message}\n\n${USAGE}`);
        return EXIT.usage;
      }
      if (error instanceof RepairHandoffError || error instanceof AuthorizationError) {
        console.error(`repair authorization error: ${message}`);
        return EXIT.usage;
      }
      const { message: described, code } = describeError(error);
      console.error(`repair command error${code ? ` (${code})` : ""}: ${described}`);
      return EXIT.unexpected;
    }
  }

  let hooks: StageHooks | undefined;
  try {
    hooks = hooksFrom(values);
    githubFlagsCheck(values);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n\n${USAGE}`);
      return EXIT.usage;
    }
    throw error;
  }

  const runId = values["run-id"] ?? defaultRunId();
  try {
    // Loaded lazily: the Omega runtime is large, and usage errors should not pay for it.
    const { resolveInvestigatorSettings } = await import("./engine/investigator/model.ts");
    const investigator = await resolveInvestigatorSettings({
      model: values.model,
      modelScript: values["model-script"],
      timeoutMs: values["investigator-timeout-ms"] === undefined ? undefined : Number(values["investigator-timeout-ms"])
    });
    if (values.github) {
      const { runGitHubMode } = await import("./github/cli.ts");
      return await runGitHubMode({
        values,
        runsDir,
        investigator,
        hooks,
        onInvestigatorProgress: printInvestigatorProgress
      });
    }
    const { runOrResume } = await import("./engine/run.ts");
    const result = await runOrResume({
      runId,
      runsDir,
      fixturePath: values.fixture ?? join(projectRoot, "fixtures", "sample-failed-ci.json"),
      investigator,
      onInvestigatorProgress: printInvestigatorProgress,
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
