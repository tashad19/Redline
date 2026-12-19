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
import { StageError, describeError } from "./errors.ts";
import { writeFileAtomic } from "./fs-util.ts";
import { parseClassification, parseFailedCiRun, parseRepairPlan, parseVerification } from "./guards.ts";
import { ExecutionLog, summarizeHistory } from "./log.ts";
import { buildMorningReport, classifyFailure, loadFailure, planRepair, verifyPlan } from "./stages.ts";
import type { StageName } from "./types.ts";

/** Test and demo hooks for simulating trouble inside a stage. They never change what a stage computes. */
export type StageHooks = {
  /** `kill` SIGKILLs this process inside the stage; `hang` blocks forever so another process can kill it. */
  interrupt?: { stage: StageName; mode: "kill" | "hang" };
  /** Makes the stage throw `remaining` times (in this process only), then behave normally. */
  failDuring?: { stage: StageName; remaining: number };
};

export type EngineContext = {
  runId: string;
  runDir: string;
  log: ExecutionLog;
  hooks?: StageHooks;
  now?: () => Date;
};

export const WORKFLOW_ID = "redline-engine-spike";

async function applyHooks(ctx: EngineContext, stage: StageName): Promise<void> {
  const interrupt = ctx.hooks?.interrupt;
  if (interrupt?.stage === stage) {
    ctx.log.write(interrupt.mode === "kill" ? "interrupt.kill" : "interrupt.hang", { stage });
    if (interrupt.mode === "kill") process.kill(process.pid, "SIGKILL");
    await new Promise<never>(() => setInterval(() => undefined, 1_000));
  }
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
    await applyHooks(ctx, stage);
    const result = await work();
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

export function createStageTools(ctx: EngineContext): ToolDefinition[] {
  const now = ctx.now ?? (() => new Date());
  return [
    tool({
      name: "load_failure",
      description: "Load and validate a sample failed CI run.",
      inputSchema: schema({ fixturePath: "string" }),
      execute: ({ fixturePath }: { fixturePath: string }) => instrument(ctx, "load_failure", () => loadFailure(fixturePath))
    }),
    tool({
      name: "classify_failure",
      description: "Investigate the job log and classify the failure.",
      inputSchema: schema({ failure: "object" }),
      execute: ({ failure }: { failure: JsonValue }) =>
        instrument(ctx, "classify_failure", () => classifyFailure(parseFailedCiRun("classify_failure", failure)))
    }),
    tool({
      name: "plan_repair",
      description: "Produce a structured, policy-checked repair plan.",
      inputSchema: schema({ failure: "object", classification: "object" }),
      execute: ({ failure, classification }: { failure: JsonValue; classification: JsonValue }) =>
        instrument(ctx, "plan_repair", () =>
          planRepair(parseFailedCiRun("plan_repair", failure), parseClassification("plan_repair", classification))
        )
    }),
    tool({
      name: "verify_plan",
      description: "Dry-run verification of the repair plan against the evidence and the trust boundary.",
      inputSchema: schema({ failure: "object", classification: "object", plan: "object" }),
      execute: ({ failure, classification, plan }: { failure: JsonValue; classification: JsonValue; plan: JsonValue }) =>
        instrument(ctx, "verify_plan", () =>
          verifyPlan(
            parseFailedCiRun("verify_plan", failure),
            parseClassification("verify_plan", classification),
            parseRepairPlan("verify_plan", plan)
          )
        )
    }),
    tool({
      name: "write_morning_report",
      description: "Write the morning handover report. Rewriting it is idempotent.",
      inputSchema: schema({ failure: "object", classification: "object", plan: "object", verification: "object" }),
      execute: (input: { failure: JsonValue; classification: JsonValue; plan: JsonValue; verification: JsonValue }) =>
        instrument(ctx, "write_morning_report", () => {
          const stage = "write_morning_report";
          const markdownPath = join(ctx.runDir, "morning-report.md");
          const report = buildMorningReport({
            runId: ctx.runId,
            failure: parseFailedCiRun(stage, input.failure),
            classification: parseClassification(stage, input.classification),
            plan: parseRepairPlan(stage, input.plan),
            verification: parseVerification(stage, input.verification),
            history: summarizeHistory(ctx.log.read()),
            markdownPath,
            now: now()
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
    description: "Load a failed CI run, classify it, plan a repair, verify the plan and write a morning report.",
    steps: [
      inputStep(),
      // The only stage with a retry: reading a file can fail transiently. Validation errors are deterministic and fail on both attempts.
      toolStep("load_failure", "load_failure", {
        arguments: { fixturePath: "{{input.fixturePath}}" },
        retry: { maxAttempts: 2, backoffMs: 25 }
      }),
      toolStep("classify_failure", "classify_failure", {
        arguments: { failure: "{{nodes.load_failure.content}}" }
      }),
      toolStep("plan_repair", "plan_repair", {
        arguments: { failure: "{{nodes.load_failure.content}}", classification: "{{nodes.classify_failure.content}}" }
      }),
      toolStep("verify_plan", "verify_plan", {
        arguments: {
          failure: "{{nodes.load_failure.content}}",
          classification: "{{nodes.classify_failure.content}}",
          plan: "{{nodes.plan_repair.content}}"
        }
      }),
      toolStep("write_morning_report", "write_morning_report", {
        arguments: {
          failure: "{{nodes.load_failure.content}}",
          classification: "{{nodes.classify_failure.content}}",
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
