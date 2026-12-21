import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";
import type { AgentWorkflow, AgentWorkflowStreamEventHandler, JsonObject, JsonValue, ToolDefinition } from "@future-agi/omega-core";
import { StageError, describeError, githubStageError, isRetryableIngestFailure, isRetryableInvestigatorFailure } from "./errors.ts";
import { writeFileAtomic } from "./fs-util.ts";
import { parseFailedCiRun, parseFailureInput, parseInvestigation, parseLocalization, parseRepairPlan, parseSonarIntelligence, parseVerification } from "./guards.ts";
import { investigate, type InvestigatorProgress } from "./investigator/investigator.ts";
import { MAX_TIMEOUT_MS, type InvestigatorSettings } from "./investigator/model.ts";
import { ExecutionLog, summarizeHistory } from "./log.ts";
import { buildMorningReport, loadFailure, planRepair, verifyPlan } from "./stages.ts";
import type { GitHubClient } from "../github/client.ts";
import { ingestGitHubFailure } from "../github/ingest.ts";
import { gatherSonarIntelligence, notApplicable, notConfigured, type SonarContext } from "../sonar/intel.ts";
import type { SonarIntelligence } from "../sonar/types.ts";
import { GitHubRepositoryReader } from "../localize/github-reader.ts";
import { localizationNotApplicable, localizationUnavailable, localizeFailure } from "../localize/localize.ts";
import type { Localization, RepositoryReader } from "../localize/types.ts";
import type { FailedCiRun, FailureInput, StageName } from "./types.ts";
import { createVerifiedRepairHandoff, persistVerifiedRepairHandoff, repairHandoffPath } from "../repair/handoff.ts";

/** Test and demo hooks for simulating trouble inside a stage. They never change what a stage computes. */
export type StageHooks = {
  /**
   * `kill` SIGKILLs this process inside the stage; `hang` blocks forever so another process can kill it.
   * `point: "start"` (the default) fires before the stage's work, `"end"` after the work finished but before the
   * stage's result reaches a checkpoint, so the work is lost.
   */
  interrupt?: { stage: StageName; mode: "kill" | "hang"; point?: "start" | "end" };
  /** Makes the stage throw `remaining` times (in this process only), then behave normally. */
  failDuring?: { stage: StageName; remaining: number };
};

export type EngineContext = {
  runId: string;
  runDir: string;
  log: ExecutionLog;
  investigator: InvestigatorSettings;
  /** Read-only GitHub access for a run whose failure comes from GitHub. Never stored in a checkpoint. */
  github?: GitHubClient;
  /** Read-only SonarQube access. Without it the Sonar stage records `not_configured`. Never stored in a checkpoint. */
  sonar?: SonarContext;
  /**
   * Read-only access to the failing repository, for test-to-source localization. Defaults to the GitHub client's own read access
   * (`GitHubRepositoryReader`); a test can supply an in-memory repository. Never stored in a checkpoint.
   */
  repository?: RepositoryReader;
  onInvestigatorProgress?: InvestigatorProgress;
  hooks?: StageHooks;
  now?: () => Date;
};

export const WORKFLOW_ID = "redline-engine-spike";

/**
 * How often one investigation can be tried, in layers that multiply, so each is kept small:
 *  1. inside the provider, Omega resends a stalled stream once and retries a transport error `OLLAMA_TRANSPORT_RETRIES` time.
 *     Omega's runtime retry layer (`modelRetry`) skips an error that layer already retried, so it adds no requests;
 *  2. the investigator's own repair turn re-asks once about a reply that is not valid JSON (it sends the validation error back);
 *  3. here, the workflow runs the whole attempt again, once, but only for a cause that can clear by itself (a slow or stalled
 *     model, a dropped connection, a server error). A rejected key, a missing model, an invalid reply, evidence that is not in
 *     the log, a refusal or a tool call fail the same way again, so they are not retried here. The watcher still resumes a
 *     failed run on a later poll, which is a visible, bounded retry rather than a blind one.
 * Each investigation attempt is also bounded by the investigator deadline (`REDLINE_INVESTIGATOR_TIMEOUT_MS`).
 */
export const INVESTIGATOR_MAX_ATTEMPTS = 2;
// Fixed, and longer than any configurable investigator timeout: a checkpoint is only resumable by an identical graph, and the
// investigator enforces its own, configurable, deadline well inside this one.
const INVESTIGATOR_STEP_TIMEOUT_MS = MAX_TIMEOUT_MS + 30_000;
/** Every SonarQube request of the intelligence stage must finish within this; each also has its own deadline and bounded retries. */
export const SONAR_STAGE_DEADLINE_MS = 90_000;
const SONAR_STEP_TIMEOUT_MS = SONAR_STAGE_DEADLINE_MS + 30_000;
/** Every repository request of the localization stage must finish within this; each also has its own deadline and bounded retries. */
export const LOCALIZE_STAGE_DEADLINE_MS = 90_000;
const LOCALIZE_STEP_TIMEOUT_MS = LOCALIZE_STAGE_DEADLINE_MS + 30_000;

async function applyInterrupt(ctx: EngineContext, stage: StageName, point: "start" | "end"): Promise<void> {
  const interrupt = ctx.hooks?.interrupt;
  if (interrupt?.stage !== stage || (interrupt.point ?? "start") !== point) return;
  ctx.log.write(interrupt.mode === "kill" ? "interrupt.kill" : "interrupt.hang", { stage, point });
  if (interrupt.mode === "kill") process.kill(process.pid, "SIGKILL");
  await new Promise<never>(() => setInterval(() => undefined, 1_000));
}

function applyFailure(ctx: EngineContext, stage: StageName): void {
  const failure = ctx.hooks?.failDuring;
  if (failure?.stage === stage && failure.remaining > 0) {
    failure.remaining -= 1;
    throw new StageError(stage, "INJECTED_FAILURE", "failure injected by the test hook");
  }
}

/** Every stage runs through here, so the log records real executions: a stage that did not run again leaves no new `stage.started`. */
async function instrument<T extends JsonValue>(ctx: EngineContext, stage: StageName, work: () => T | Promise<T>): Promise<T> {
  const startedAt = Date.now();
  ctx.log.write("stage.started", { stage });
  try {
    await applyInterrupt(ctx, stage, "start");
    applyFailure(ctx, stage);
    const result = await work();
    await applyInterrupt(ctx, stage, "end");
    ctx.log.write("stage.completed", { stage, durationMs: Date.now() - startedAt });
    return result;
  } catch (error) {
    const { message, code } = describeError(error);
    ctx.log.write("stage.failed", { stage, code, message, durationMs: Date.now() - startedAt });
    throw error;
  }
}

function schema(properties: Record<string, "string" | "object">): JsonObject {
  return {
    type: "object",
    properties: Object.fromEntries(Object.entries(properties).map(([key, type]) => [key, { type }])),
    required: Object.keys(properties),
    additionalProperties: false
  };
}

/** Stage 1: a failure from a fixture file, or fetched read-only from GitHub. Either way the result is the same normalized shape. */
async function loadFailureFrom(ctx: EngineContext, input: FailureInput): Promise<FailedCiRun> {
  if (input.kind === "fixture") return loadFailure(input.fixturePath);
  if (ctx.github === undefined) {
    throw githubStageError("GITHUB_NOT_CONFIGURED", "this run takes its failure from GitHub, but no GitHub client is configured (set GITHUB_TOKEN and GITHUB_REPOSITORY)");
  }
  return ingestGitHubFailure(ctx.github, input, {
    ...(ctx.now ? { now: ctx.now } : {}),
    log: (event, data) => ctx.log.write(event, data)
  });
}

/**
 * Stage 3: which changed files a failing test imports, read-only and deterministic (no model). Sample data is never looked up. A
 * repository that cannot be read becomes an explicit `unavailable` result, not a failed stage and not "nothing is related".
 */
async function localizationFor(ctx: EngineContext, failure: FailedCiRun): Promise<Localization> {
  if (failure.source.kind === "fixture" && ctx.repository === undefined) return localizationNotApplicable(failure);
  const reader =
    ctx.repository ??
    (ctx.github === undefined
      ? undefined
      : new GitHubRepositoryReader(
          ctx.github.scoped({
            signal: AbortSignal.timeout(LOCALIZE_STAGE_DEADLINE_MS),
            observer: (event) => ctx.log.write("github.request", { ...event })
          }),
          failure.repository
        ));
  if (reader === undefined) return localizationUnavailable(failure, "no repository access is configured for this run");
  const result = await localizeFailure(failure, reader);
  ctx.log.write("localize.completed", {
    status: result.status,
    reason: result.reason,
    failingTests: result.failingTests.length,
    candidates: result.candidates.length,
    confirmed: result.candidates.filter((candidate) => candidate.confirmed).length,
    filesRead: result.limits.filesRead
  });
  return result;
}

/**
 * Stage 3: what SonarQube says about this failure, read-only. Sample data is never looked up, and a SonarQube problem becomes an
 * explicit status in the result instead of a failed stage, so the run still ends in a report that says what is missing.
 */
async function sonarIntelligenceFor(ctx: EngineContext, failure: FailedCiRun): Promise<SonarIntelligence> {
  if (failure.source.kind === "fixture") return notApplicable(failure);
  if (ctx.sonar === undefined) return notConfigured(failure);
  const result = await gatherSonarIntelligence(failure, ctx.sonar, {
    ...(ctx.now ? { now: ctx.now } : {}),
    log: (event, data) => ctx.log.write(event, data),
    signal: AbortSignal.timeout(SONAR_STAGE_DEADLINE_MS)
  });
  ctx.log.write("sonar.completed", {
    status: result.status,
    reasonCode: result.reasonCode,
    scope: result.analysis?.scope ?? null,
    commitMatch: result.analysis?.commitMatch ?? null,
    gate: result.qualityGate?.state === "available" ? result.qualityGate.data.status : null
  });
  return result;
}

export function createStageTools(ctx: EngineContext): ToolDefinition[] {
  const now = ctx.now ?? (() => new Date());
  return [
    tool({
      name: "load_failure",
      description: "Load and validate a failed CI run, from a sample fixture or (read-only) from the GitHub REST API.",
      inputSchema: schema({ source: "object" }),
      execute: ({ source }: { source: JsonValue }) =>
        instrument(ctx, "load_failure", () => loadFailureFrom(ctx, parseFailureInput("load_failure", source)))
    }),
    tool({
      name: "investigate_failure",
      description: "Run the read-only Failure Investigator agent on the failed CI run and return its validated diagnosis.",
      inputSchema: schema({ failure: "object" }),
      execute: ({ failure }: { failure: JsonValue }) =>
        instrument(ctx, "investigate_failure", () =>
          investigate(parseFailedCiRun("investigate_failure", failure), ctx.investigator, (event, data) => {
            ctx.log.write(event, data);
            ctx.onInvestigatorProgress?.(event, data);
          })
        )
    }),
    tool({
      name: "localize_failure",
      description: "Read-only, deterministic: which files changed by the change are imported by the failing tests, from the repository's own import statements.",
      inputSchema: schema({ failure: "object" }),
      execute: ({ failure }: { failure: JsonValue }) =>
        instrument(ctx, "localize_failure", () => localizationFor(ctx, parseFailedCiRun("localize_failure", failure)) as Promise<JsonValue>)
    }),
    tool({
      name: "gather_sonar_intelligence",
      description: "Read-only SonarQube findings for the failing commit or pull request, or an explicit statement that none are available.",
      inputSchema: schema({ failure: "object" }),
      execute: ({ failure }: { failure: JsonValue }) =>
        instrument(ctx, "gather_sonar_intelligence", () =>
          sonarIntelligenceFor(ctx, parseFailedCiRun("gather_sonar_intelligence", failure)) as Promise<JsonValue>
        )
    }),
    tool({
      name: "plan_repair",
      description: "Produce a structured, policy-checked repair plan.",
      inputSchema: schema({ failure: "object", investigation: "object", sonar: "object", localization: "object" }),
      execute: ({ failure, investigation, sonar, localization }: { failure: JsonValue; investigation: JsonValue; sonar: JsonValue; localization: JsonValue }) =>
        instrument(ctx, "plan_repair", () =>
          planRepair(
            parseFailedCiRun("plan_repair", failure),
            parseInvestigation("plan_repair", investigation),
            parseSonarIntelligence("plan_repair", sonar),
            parseLocalization("plan_repair", localization)
          )
        )
    }),
    tool({
      name: "verify_plan",
      description: "Dry-run verification of the repair plan against the evidence, SonarQube's findings, the localization and the trust boundary.",
      inputSchema: schema({ failure: "object", investigation: "object", plan: "object", sonar: "object", localization: "object" }),
      execute: ({ failure, investigation, plan, sonar, localization }: { failure: JsonValue; investigation: JsonValue; plan: JsonValue; sonar: JsonValue; localization: JsonValue }) =>
        instrument(ctx, "verify_plan", () =>
          verifyPlan(
            parseFailedCiRun("verify_plan", failure),
            parseInvestigation("verify_plan", investigation),
            parseRepairPlan("verify_plan", plan),
            parseSonarIntelligence("verify_plan", sonar),
            parseLocalization("verify_plan", localization)
          )
        )
    }),
    tool({
      name: "write_morning_report",
      description: "Write the morning handover report. Rewriting it is idempotent.",
      inputSchema: schema({ failure: "object", investigation: "object", sonar: "object", localization: "object", plan: "object", verification: "object" }),
      execute: (input: { failure: JsonValue; investigation: JsonValue; sonar: JsonValue; localization: JsonValue; plan: JsonValue; verification: JsonValue }) =>
        instrument(ctx, "write_morning_report", () => {
          const stage = "write_morning_report";
          const markdownPath = join(ctx.runDir, "morning-report.md");
        const generatedAt = now();
        const failure = parseFailedCiRun(stage, input.failure);
        const investigation = parseInvestigation(stage, input.investigation);
        const sonar = parseSonarIntelligence(stage, input.sonar);
        const localization = parseLocalization(stage, input.localization);
        const plan = parseRepairPlan(stage, input.plan);
        const verification = parseVerification(stage, input.verification);
        const handoff = createVerifiedRepairHandoff({ runId: ctx.runId, failure, investigation, sonar, localization, plan, verification, now: generatedAt });
        const repairHandoff = handoff
          ? {
              artifactPath: "repair/handoff.json",
              planDigest: persistVerifiedRepairHandoff(repairHandoffPath(ctx.runDir), handoff).planDigest,
              eligible: handoff.eligibilityProblems.length === 0,
              blockedReasons: handoff.eligibilityProblems
            }
          : undefined;
        if (handoff && repairHandoff) ctx.log.write("repair.handoff.persisted", { planDigest: repairHandoff.planDigest, eligible: repairHandoff.eligible });
          const report = buildMorningReport({
            runId: ctx.runId,
          failure,
          investigation,
          sonar,
          localization,
          plan,
          verification,
          ...(repairHandoff ? { repairHandoff } : {}),
            history: summarizeHistory(ctx.log.read()),
            markdownPath,
          now: generatedAt
          });
          writeFileAtomic(markdownPath, report.markdown);
          writeFileAtomic(join(ctx.runDir, "morning-report.json"), JSON.stringify(report, null, 2));
          return report;
        })
    })
  ];
}

/** Five tool steps, one per superstep, so Omega takes one checkpoint per stage. Tool arguments are templated from earlier stage outputs. */
export function buildWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: WORKFLOW_ID,
    name: "Redline engine spike",
    description: "Load a failed CI run, investigate it with an Omega agent, relate the failing tests to the changed files, read SonarQube's findings, plan a repair, verify the plan and write a morning report.",
    steps: [
      inputStep(),
      // Reading a file can fail transiently, and so can GitHub (its client has its own bounded retries on top). Validation errors
      // are deterministic and fail on both attempts; a bad token, a missing repository or a run with nothing to investigate is
      // not retried at all.
      toolStep("load_failure", "load_failure", {
        arguments: { source: "{{input.source}}" },
        retry: { maxAttempts: 2, backoffMs: 25, retryOn: isRetryableIngestFailure }
      }),
      // The Failure Investigator. A transient failure (a slow or stalled model, a dropped connection, a server error) fails the
      // attempt and Omega asks again once, after a jittered, exponentially growing wait. A permanent one (see
      // INVESTIGATOR_MAX_ATTEMPTS) is not retried. A reply that never validates leaves a failed checkpoint and no diagnosis, so a
      // resume asks the model again rather than reusing a bad answer.
      toolStep("investigate_failure", "investigate_failure", {
        arguments: { failure: "{{nodes.load_failure.content}}" },
        retry: {
          maxAttempts: INVESTIGATOR_MAX_ATTEMPTS,
          backoffMs: 2_000,
          backoffFactor: 2,
          maxIntervalMs: 15_000,
          jitter: true,
          retryOn: isRetryableInvestigatorFailure
        },
        config: { timeoutMs: INVESTIGATOR_STEP_TIMEOUT_MS }
      }),
      toolStep("localize_failure", "localize_failure", {
        arguments: { failure: "{{nodes.load_failure.content}}" },
        // No retry: the GitHub client retries transient failures itself, and what it cannot read is recorded as unavailable.
        config: { timeoutMs: LOCALIZE_STEP_TIMEOUT_MS }
      }),
      toolStep("gather_sonar_intelligence", "gather_sonar_intelligence", {
        arguments: { failure: "{{nodes.load_failure.content}}" },
        // No retry: the client retries transient failures itself, and what it cannot get is recorded as unavailable, not thrown.
        config: { timeoutMs: SONAR_STEP_TIMEOUT_MS }
      }),
      toolStep("plan_repair", "plan_repair", {
        arguments: {
          failure: "{{nodes.load_failure.content}}",
          investigation: "{{nodes.investigate_failure.content}}",
          sonar: "{{nodes.gather_sonar_intelligence.content}}",
          localization: "{{nodes.localize_failure.content}}"
        }
      }),
      toolStep("verify_plan", "verify_plan", {
        arguments: {
          failure: "{{nodes.load_failure.content}}",
          investigation: "{{nodes.investigate_failure.content}}",
          sonar: "{{nodes.gather_sonar_intelligence.content}}",
          localization: "{{nodes.localize_failure.content}}",
          plan: "{{nodes.plan_repair.content}}"
        }
      }),
      toolStep("write_morning_report", "write_morning_report", {
        arguments: {
          failure: "{{nodes.load_failure.content}}",
          investigation: "{{nodes.investigate_failure.content}}",
          sonar: "{{nodes.gather_sonar_intelligence.content}}",
          localization: "{{nodes.localize_failure.content}}",
          plan: "{{nodes.plan_repair.content}}",
          verification: "{{nodes.verify_plan.content}}"
        }
      }),
      outputStep("final", { inputFrom: "nodes.write_morning_report.content" })
    ]
  }).workflow;
}

/**
 * Builds a runner the same way for a fresh run and for a resume: a checkpoint holds data, not code, so the
 * resuming process must register the same tools.
 */
export function createRunner(ctx: EngineContext, onEvent: AgentWorkflowStreamEventHandler): AgentWorkflowRunner {
  const tools = new ToolRegistry({ validateInput: true });
  for (const definition of createStageTools(ctx)) tools.register(definition);
  return new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    agents: [],
    // Recovery is by checkpoint, and each stage is idempotent (it recomputes or overwrites its own output), so the
    // stage that was in flight at a crash simply runs again. `false` opts out of the tool journal and its warning.
    journal: false,
    onEvent
  });
}
