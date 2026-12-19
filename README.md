# Redline

Redline is a proposed autonomous AI-powered CI recovery team for the Night Shift hackathon. Its name refers both to failing red CI checks and to the trust boundary between autonomous actions and changes requiring human approval.

## Intended architecture

1. Observe failed GitHub Actions workflows and gather diagnostic evidence.
2. Investigate failures and propose safe fixes using an Omega-powered team.
3. Delegate code changes to Tirion, subject to the appropriate human approval boundary.
4. Verify proposed changes with tests and SonarQube.
5. Record run artifacts and produce a morning report for human review.

These are plans, not implemented capabilities, except for the **engine spike** described below: a five-stage Omega workflow that proves checkpointed, crash-safe execution on sample data. No GitHub API, Tirion or SonarQube integration exists yet. The official Future AGI Omega packages provide the intended runtime, SDK, and memory foundations; consult the [installation guide](https://docs.futureagi.com/docs/omega/get-started/installation/), [SDK and core reference](https://docs.futureagi.com/docs/omega/reference/sdk-api/), and [memory reference](https://docs.futureagi.com/docs/omega/reference/packages/memory/) before integrating them. The spike follows the official [crash-safe workflow cookbook](https://docs.futureagi.com/docs/omega/cookbook/39-crash-safe-workflow) and uses the installed `@future-agi/omega-core` 1.5.0 APIs (`defineWorkflow`, `toolStep`, `AgentWorkflowRunner`, `resume`).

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
| `classify_failure` | Investigate the job log with rule-based signatures; produce a category, confidence and log-line evidence. |
| `plan_repair` | Produce a structured plan and apply the trust boundary: `attempt_fix`, `report_only` or `escalate`, with a risk level. |
| `verify_plan` | Dry-run verification: evidence matches the log, scope stays within the pull request, the plan respects the trust boundary. No code or tests are run. |
| `write_morning_report` | Write `morning-report.md` and `morning-report.json`, including how often the run was resumed. |

Run it (the same command starts a run, resumes it, or reports that it already finished):

```sh
npm run spike -- --run-id demo
```

Everything for a run lives in `runs/<run-id>/`:

- `checkpoint.json` — the latest Omega checkpoint, written atomically (temp file, fsync, rename) before the next stage starts. This is what a restart resumes from.
- `checkpoints.jsonl` — one line per checkpoint (phase, completed and next steps).
- `execution.log.jsonl` — timestamped, per-process log: `process.started`, `stage.started`, `stage.completed`, `stage.failed`, `interrupt.*` and Omega workflow events.
- `morning-report.md` / `morning-report.json` — the handover.

A stage logs `stage.started` from inside its own execution, so the log shows what really ran. A completed stage never logs `stage.started` again after a restart.

### Simulating an interruption

Hard-crash the process inside a stage (it SIGKILLs itself, with no cleanup), then run the same command again:

```sh
npm run spike -- --run-id demo --crash-during plan_repair
npm run spike -- --run-id demo
```

The second command prints `resumed from after_superstep checkpoint; completed [input, load_failure, classify_failure], next [plan_repair]`. `load_failure` and `classify_failure` are not executed again; `plan_repair` runs again because it was in flight when the process died.

To kill it from outside instead, hang a stage and terminate the process yourself:

```sh
npm run spike -- --run-id demo2 --hang-during plan_repair
# in another terminal, once "interrupt.hang" appears in runs/demo2/execution.log.jsonl:
Stop-Process -Id <pid from the log>
npm run spike -- --run-id demo2
```

Valid stages for `--crash-during` and `--hang-during`: `load_failure`, `classify_failure`, `plan_repair`, `verify_plan`, `write_morning_report`. To replay a run from scratch, use a new `--run-id` or delete `runs/<run-id>`.

Other options: `--runs-dir <dir>`, `--fixture <file>`, `--help`. Exit codes: `0` success, `2` usage error, `3` workflow failed (re-run the same command to resume from the failed stage), `4` unexpected or state error (for example a corrupt checkpoint, which Redline refuses to guess around).

### Design notes and limits

- Recovery is by Omega workflow checkpoints, not an in-memory variable. The runner is built the same way for a fresh run and a resume, because a checkpoint holds data, not code.
- Omega's tool journal is turned off (`journal: false`). A stage that was running at the moment of a crash runs again on resume, so every stage is idempotent: it recomputes its result or overwrites its own output file. A stage that talks to an outside system later (GitHub, Tirion) must use idempotency keys, as the cookbook does for its courier booking.
- A crash after a stage finishes but before its checkpoint is written also re-runs that stage; checkpoints are written synchronously as soon as Omega emits them, so the window is tiny.
- The stages are deterministic rules, not model calls, so the spike needs no API keys.

## Environment

Copy `.env.example` to `.env` when integrations are implemented. The variables are placeholders only: nothing currently loads or consumes them. Keep credentials and generated run artifacts local; do not commit secrets.

## Directories

- `src/engine/` — the workflow, stages, checkpoint store and execution log; `src/cli.ts` is the spike entry point.
- `fixtures/` — the sample failed-CI run.
- `tests/` — stage unit tests, in-process workflow tests, and recovery tests that kill and restart real processes.
- `runs/` — local, ignored run artifacts; these may contain sensitive diagnostic data. Tests create and remove `test-*` runs here (set `REDLINE_KEEP_TEST_RUNS=1` to keep them).

