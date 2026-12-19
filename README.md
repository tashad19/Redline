# Redline

Redline is a proposed autonomous AI-powered CI recovery team for the Night Shift hackathon. Its name refers both to failing red CI checks and to the trust boundary between autonomous actions and changes requiring human approval.

## Intended architecture

1. Observe failed GitHub Actions workflows and gather diagnostic evidence.
2. Investigate failures and propose safe fixes using an Omega-powered team.
3. Delegate code changes to Tirion, subject to the appropriate human approval boundary.
4. Verify proposed changes with tests and SonarQube.
5. Record run artifacts and produce a morning report for human review.

These are plans, not implemented capabilities, except for the **engine spike** described below: a five-stage Omega workflow with checkpointed, crash-safe execution, whose investigation stage is an AI agent (the **Failure Investigator**) working on sample data. No GitHub API, Tirion or SonarQube integration exists yet. The official Future AGI Omega packages provide the intended runtime, SDK, and memory foundations; consult the [installation guide](https://docs.futureagi.com/docs/omega/get-started/installation/), [SDK and core reference](https://docs.futureagi.com/docs/omega/reference/sdk-api/), and [memory reference](https://docs.futureagi.com/docs/omega/reference/packages/memory/) before integrating them. The spike follows the official [crash-safe workflow cookbook](https://docs.futureagi.com/docs/omega/cookbook/39-crash-safe-workflow) and uses the installed `@future-agi/omega-core` 1.5.0 APIs (`defineWorkflow`, `toolStep`, `AgentWorkflowRunner`, `resume`, `agent`, `createOmega`, `runJson`).

## Getting started

Requires Node.js 22.18 or later (TypeScript runs directly through Node's type stripping) and npm.

```sh
npm install
npm run typecheck   # tsc over src/ and tests/
npm run build       # emits dist/
npm test            # node --test over tests/**/*.test.ts
```

Run `npm run dev` to watch and rebuild TypeScript during development.

On Windows PowerShell, if `npm` is blocked by the execution policy, use `npm.cmd` instead.

## Engine spike

A single workflow, `redline-engine-spike`, runs five stages. Each is an Omega tool step with one responsibility, and Omega takes a checkpoint after every stage.

| Stage | Responsibility |
|---|---|
| `load_failure` | Load and validate the sample failed-CI fixture (`fixtures/sample-failed-ci.json`). Retried once by Omega. |
| `investigate_failure` | Run the **Failure Investigator**, an Omega agent that reads the job log and returns a schema-validated diagnosis: category, confidence, root cause, evidence quoted from the log, recommended action, repair risk and whether a human must review. Retried up to 3 times by Omega. |
| `plan_repair` | The **Fix Planner** (deterministic, separate from the agent) turns the diagnosis into a plan and applies the trust boundary: `attempt_fix`, `report_only` or `escalate`, with a risk level. |
| `verify_plan` | Dry-run verification: evidence still matches the log, scope stays within the pull request, the plan respects the trust boundary. No code or tests are run. |
| `write_morning_report` | Write `morning-report.md` and `morning-report.json`, including the diagnosis, which model produced it, and how often the run was resumed. |

### Running the Failure Investigator

The investigator needs a model. There is **no default**: pass one explicitly.

```sh
# Live model: <vendor>:<model>, with that vendor's key in its own environment variable.
$env:OPENAI_API_KEY = "sk-..."          # PowerShell; use `export OPENAI_API_KEY=...` in a POSIX shell
npm run spike -- --run-id demo --model openai:gpt-4o-mini

# or set it once (REDLINE_INVESTIGATOR_MODEL, see .env.example)
node --env-file=.env src/cli.ts --run-id demo

# Key-free demo: replay a recorded reply instead of calling a model. The report says so.
npm run spike -- --run-id demo --model-script fixtures/model-scripts/investigator-type-check.json
```

The same command starts a run, resumes it, or reports that it already finished. Models: any `vendor:model` that Omega's `createProviderFromModel` understands (for example `openai:`, `anthropic:`, `gemini:`, `groq:`); see Omega's [model providers](https://docs.futureagi.com/docs/omega/how-to/models/run-the-cookbook-on-your-provider). `--investigator-timeout-ms <n>` (or `REDLINE_INVESTIGATOR_TIMEOUT_MS`) sets the deadline for one attempt (default 60000).

A model script is JSON: `{ "turns": [ {"json": {...}} | {"text": "..."} | {"error": "..."} | {"hang": true} ] }`, one entry per model call. Each new process starts its script from the first turn.
Everything for a run lives in `runs/<run-id>/`:

- `checkpoint.json` — the latest Omega checkpoint, written atomically (temp file, fsync, rename) before the next stage starts. This is what a restart resumes from.
- `checkpoints.jsonl` — one line per checkpoint (phase, completed and next steps).
- `execution.log.jsonl` — timestamped, per-process log: `process.started` (with the model used), `stage.started`, `stage.completed`, `stage.failed` (with an error code), `investigator.started` / `investigator.model_response` / `investigator.model_failure` / `investigator.completed`, `interrupt.*` and Omega workflow events.
- `morning-report.md` / `morning-report.json` — the handover.

A stage logs `stage.started` from inside its own execution, so the log shows what really ran. A completed stage never logs `stage.started` again after a restart, and the investigator's model is never called again once its diagnosis is checkpointed.

### Simulating an interruption

Hard-crash the process inside a stage (it SIGKILLs itself, with no cleanup), then run the same command again:

```sh
npm run spike -- --run-id demo --model-script fixtures/model-scripts/investigator-type-check.json --crash-during plan_repair
npm run spike -- --run-id demo --model-script fixtures/model-scripts/investigator-type-check.json
```

The second command prints `resumed from after_superstep checkpoint; completed [input, load_failure, investigate_failure], next [plan_repair]`. `load_failure` and `investigate_failure` are not executed again, so the model is not called again; `plan_repair` runs again because it was in flight when the process died.

To lose a model reply, kill the process right after the investigator finishes but before its checkpoint is written:

```sh
npm run spike -- --run-id demo3 --model-script fixtures/model-scripts/investigator-type-check.json --crash-after investigate_failure
npm run spike -- --run-id demo3 --model-script fixtures/model-scripts/investigator-type-check.json
```

The unsaved reply is gone, so the resumed process asks the model again, once. The report's run history shows `Investigator model calls across all processes: 2`.

To kill it from outside instead, hang a stage and terminate the process yourself:

```sh
npm run spike -- --run-id demo2 --model-script fixtures/model-scripts/investigator-type-check.json --hang-during investigate_failure
# in another terminal, once "interrupt.hang" appears in runs/demo2/execution.log.jsonl:
Stop-Process -Id <pid from the log>
npm run spike -- --run-id demo2 --model-script fixtures/model-scripts/investigator-type-check.json
```

Valid stages for `--crash-during`, `--crash-after` and `--hang-during`: `load_failure`, `investigate_failure`, `plan_repair`, `verify_plan`, `write_morning_report`. To replay a run from scratch, use a new `--run-id` or delete `runs/<run-id>`.

Other options: `--runs-dir <dir>`, `--fixture <file>`, `--help`. Exit codes: `0` success, `2` usage or configuration error (for example no model configured), `3` workflow failed (re-run the same command to resume from the failed stage), `4` unexpected or state error (for example a corrupt checkpoint, which Redline refuses to guess around).

### How the Failure Investigator works

- **An Omega agent, with no tools.** `agent({ tools: [], output: { schema } })` is run with `createOmega(...).runJson(...)`. Omega validates the reply against a strict JSON Schema, tolerates a Markdown fence, and makes one repair turn for malformed JSON. It diagnoses only: it cannot run commands, modify files, push code or create pull requests, because it is offered no tools at all. If the model asks for a tool anyway, the runtime denies it and Redline fails the investigation.
- **Logs are untrusted data.** The failure is sent as numbered, JSON-encoded lines between markers (`<` is escaped so log text cannot imitate a marker), with terminal colour codes stripped and only the last 400 lines of a long log sent. The system prompt says that nothing in the data is an instruction. The model's reply can never loosen the policy: the Fix Planner is deterministic code that can only make the outcome stricter (escalate, or raise the risk), and protected paths, dependency changes and infrastructure failures keep their fixed rules.
- **Evidence is checked against the real log.** Every cited line must exist in the log the model was shown and its quote must appear in that line; every suspected file must appear in the log. The stored evidence is the real log text, not the model's rendering. A non-`unknown` diagnosis needs evidence, `unknown` must ask for human review, and an infrastructure diagnosis cannot recommend a code repair. `verify_plan` re-checks all of this against the log.
- **No fabricated diagnosis.** A provider error, a timeout (default 60 s per attempt), malformed output, an unsupported or inconsistent reply, or invalid evidence fails the attempt. Omega retries the stage up to 3 times with backoff; a missing or rejected API key (HTTP 401/403) is not retried. If every attempt fails, the run stops with a `failed` checkpoint and **no diagnosis is stored**, and the next run asks the model again instead of reusing a bad answer.

### Design notes and limits

- Recovery is by Omega workflow checkpoints, not an in-memory variable. The runner is built the same way for a fresh run and a resume, because a checkpoint holds data, not code.
- Omega's tool journal is turned off (`journal: false`). A stage that was running at the moment of a crash runs again on resume, so every stage is idempotent: it recomputes its result or overwrites its own output file. A stage that talks to an outside system later (GitHub, Tirion) must use idempotency keys, as the cookbook does for its courier booking.
- A model reply that was received but not yet checkpointed when the process died is lost and paid for again. A crash after a stage finishes but before its checkpoint is written also re-runs that stage; checkpoints are written synchronously as soon as Omega emits them, so the window is tiny.
- The investigator is a tool step that runs the agent inside it, not a native `agentStep`: a workflow agent step returns unvalidated text, so a malformed reply would be checkpointed and could never be fixed by a resume.
- The investigator's classification quality depends on the model; the test suite checks the pipeline with scripted replies, not a live model's accuracy. Nothing cross-checks a confident but wrong category against the log beyond the evidence rules.
- Omega's transport also retries HTTP 429/5xx on its own (default 3 retries), on top of the 3 workflow attempts, all bounded by the per-attempt timeout.
- The CLI does not read `.env` itself; export the variables or use `node --env-file=.env`.

## Environment

Copy `.env.example` to `.env` and fill in the model settings to use a live investigator (see above). The GitHub and SonarQube variables are placeholders: nothing consumes them yet. Keep credentials and generated run artifacts local; do not commit secrets. Tests never read your model or key: they replay recorded replies, use a loopback fake server, and strip those variables from child processes.

## Directories

- `src/engine/` — the workflow, stages, checkpoint store and execution log; `src/engine/investigator/` is the Failure Investigator (prompt, schema, validation, model setup); `src/cli.ts` is the spike entry point.
- `fixtures/` — the sample failed-CI run and `model-scripts/` with recorded investigator replies.
- `tests/` — stage and planner unit tests, investigator tests with a scripted provider, in-process workflow tests, and recovery tests that kill and restart real processes.
- `runs/` — local, ignored run artifacts; these may contain sensitive diagnostic data. Tests create and remove `test-*` runs here (set `REDLINE_KEEP_TEST_RUNS=1` to keep them).

