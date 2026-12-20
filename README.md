# Redline

Redline is a proposed autonomous AI-powered CI recovery team for the Night Shift hackathon. Its name refers both to failing red CI checks and to the trust boundary between autonomous actions and changes requiring human approval.

## Intended architecture

1. Observe failed GitHub Actions workflows and gather diagnostic evidence.
2. Investigate failures and propose safe fixes using an Omega-powered team.
3. Delegate code changes to Tirion, subject to the appropriate human approval boundary.
4. Verify proposed changes with tests and SonarQube.
5. Record run artifacts and produce a morning report for human review.

These are plans, not implemented capabilities, except for the **engine spike** described below: a five-stage Omega workflow with checkpointed, crash-safe execution, whose investigation stage is an AI agent (the **Failure Investigator**). Its failure comes either from a fictional sample fixture or, with `--github`, from the **read-only GitHub CI watcher** (see below), which fetches real failed workflow runs. No Tirion or SonarQube integration exists yet, and Redline never writes to GitHub. The official Future AGI Omega packages provide the intended runtime, SDK, and memory foundations; consult the [installation guide](https://docs.futureagi.com/docs/omega/get-started/installation/), [SDK and core reference](https://docs.futureagi.com/docs/omega/reference/sdk-api/), and [memory reference](https://docs.futureagi.com/docs/omega/reference/packages/memory/) before integrating them. The spike follows the official [crash-safe workflow cookbook](https://docs.futureagi.com/docs/omega/cookbook/39-crash-safe-workflow) and uses the installed `@future-agi/omega-core` 1.5.0 APIs (`defineWorkflow`, `toolStep`, `AgentWorkflowRunner`, `resume`, `agent`, `createOmega`, `runJson`).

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
| `load_failure` | The ingestion stage. Loads and validates a failed-CI run from the sample fixture (`fixtures/sample-failed-ci.json`) **or**, read-only, from the GitHub REST API, and returns the same normalized failure either way. Retried once by Omega (not at all for a bad token, a missing repository, or a run with nothing to investigate). |
| `investigate_failure` | Run the **Failure Investigator**, an Omega agent that reads the job log and returns a schema-validated diagnosis: category, confidence, root cause, evidence quoted from the log, recommended action, repair risk and whether a human must review. Retried up to 3 times by Omega. |
| `plan_repair` | The **Fix Planner** (deterministic, separate from the agent) turns the diagnosis into a plan and applies the trust boundary: `attempt_fix`, `report_only` or `escalate`, with a risk level. |
| `verify_plan` | Dry-run verification: evidence still matches the log, scope stays within the pull request, the plan respects the trust boundary. No code or tests are run. |
| `write_morning_report` | Write `morning-report.md` and `morning-report.json`, including the diagnosis, which model produced it, and how often the run was resumed. |

### Running the Failure Investigator

The investigator needs a model. There is **no default**: pass one explicitly.

#### Local Ollama (PowerShell)

Install and start Ollama, then pull the model. If it is already running and `qwen3:4b` is installed, skip those steps. Omega 1.5.0 uses Ollama's native `/api/chat` endpoint and sends the existing JSON schema as `format`; it does not use the OpenAI-compatible `/v1` endpoint. A local Ollama server needs no OpenAI subscription or API key.

```powershell
ollama serve                             # only if Ollama is not already running; use a separate terminal
ollama pull qwen3:4b                    # only if the model is not already installed
$env:OLLAMA_HOST = "http://localhost:11434"  # optional; this is the default server root, not /v1
$env:REDLINE_INVESTIGATOR_MODEL = "ollama:qwen3:4b"
$env:REDLINE_INVESTIGATOR_TIMEOUT_MS = "600000"  # local CPU inference and model loading can be slow
npm run spike -- --run-id ollama-demo
```

Set `OLLAMA_HOST` to a different HTTP(S) server root if needed; do not include `/v1`, credentials, a path, query or fragment. Remote servers receive the CI data sent to the investigator. If `OLLAMA_API_KEY` is set, Omega sends it to the configured server. You can instead pass `--model ollama:qwen3:4b --investigator-timeout-ms 600000` on the command line. If you use `.env`, copy `.env.example` to `.env`, set the same variables, and run `node --env-file=.env src/cli.ts --run-id ollama-demo`. A missing model, unreachable server, timeout or invalid diagnosis fails the investigation rather than fabricating a result; use a new run ID for a fresh run or rerun the same ID to resume.

For Ollama, Redline uses Omega's native provider with `think: false` by default, rather than relying on the model's default thinking mode. Each `/api/chat` request contains the model, system and user messages, `stream: true`, the diagnosis schema in `format`, and `options` for context, output limit and temperature. No tools are offered. The following optional environment variables configure those settings:

| Variable | Default | Allowed values |
|---|---:|---|
| `REDLINE_OLLAMA_THINK` | `false` | `true` or `false` |
| `REDLINE_OLLAMA_NUM_CTX` | `8192` | 2048–32768 tokens |
| `REDLINE_OLLAMA_NUM_PREDICT` | `1024` | 128–4096 tokens |
| `REDLINE_OLLAMA_TEMPERATURE` | `0.1` | 0–2 |

These are per-request limits, not guarantees of diagnosis quality. A response that reaches its token limit may be invalid and will fail validation or be retried. Larger context sizes use more memory; Ollama can truncate long prompts to fit, so size context appropriately for the input. The investigator deadline covers the complete attempt, including any schema-repair call and transport retries. The terminal prints investigator start, model request, response, failure and timeout progress without printing the prompt or credentials. A request message marks a logical model call; internal transport retries and streamed tokens are not separately printed.

#### Hosted or scripted model

```sh
# Live model: <vendor>:<model>, with that vendor's key in its own environment variable.
$env:OPENAI_API_KEY = "sk-..."          # PowerShell; use `export OPENAI_API_KEY=...` in a POSIX shell
npm run spike -- --run-id demo --model openai:gpt-4o-mini

# or set it once (REDLINE_INVESTIGATOR_MODEL, see .env.example)
node --env-file=.env src/cli.ts --run-id demo

# Key-free demo: replay a recorded reply instead of calling a model. The report says so.
npm run spike -- --run-id demo --model-script fixtures/model-scripts/investigator-type-check.json
```

The same command starts a run, resumes it, or reports that it already finished. Models: any `vendor:model` that Omega's `createProviderFromModel` understands (for example `ollama:`, `openai:`, `anthropic:`, `gemini:`, `groq:`); see Omega's [model providers](https://docs.futureagi.com/docs/omega/how-to/models/run-the-cookbook-on-your-provider). `--investigator-timeout-ms <n>` (or `REDLINE_INVESTIGATOR_TIMEOUT_MS`) sets the deadline for one attempt (default 60000).

A model script is JSON: `{ "turns": [ {"json": {...}} | {"text": "..."} | {"error": "..."} | {"hang": true} ] }`, one entry per model call. Each new process starts its script from the first turn.
Everything for a run lives in `runs/<run-id>/`:

- `checkpoint.json` — the latest Omega checkpoint, written atomically (temp file, fsync, rename) before the next stage starts. This is what a restart resumes from.
- `checkpoints.jsonl` — one line per checkpoint (phase, completed and next steps).
- `execution.log.jsonl` — timestamped, per-process log: `process.started` (with the model used), `stage.started`, `stage.completed`, `stage.failed` (with an error code), `investigator.started` / `investigator.model_request` / `investigator.model_response` / `investigator.model_failure` / `investigator.timeout` / `investigator.completed`, `interrupt.*` and Omega workflow events.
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
- Long prompts and logs can exceed Ollama's configured context and be truncated, potentially omitting instructions or evidence; configure sufficient context for the workload. Redline's 400-line limit is not a token-limit guarantee.
- Omega's transport also retries certain transient HTTP and connection failures on its own (default 3 retries), on top of the 3 workflow attempts, all bounded by the per-attempt timeout.
- The CLI does not read `.env` itself; export the variables or use `node --env-file=.env`.

## GitHub CI watcher (read-only)

With `--github`, Redline stops reading the fictional fixture and investigates **real failed GitHub Actions runs** of one repository. It is strictly read-only: the client can only issue `GET` requests, so it cannot create branches, commits, comments, issues or pull requests (a test asserts that every request a run sends is a `GET`).

### How it fits the workflow

```text
poll (list failed runs) ──► ledger: seen this (run, attempt)? ──► no ──► one Omega workflow run per failure
                                                                          load_failure (fetch from GitHub)
                                                                          → investigate_failure → plan_repair
                                                                          → verify_plan → write_morning_report
```

- **Polling is a small loop around the workflow, not a stage inside it.** A workflow run is one linear, checkpointed pipeline for one failure, so discovery of *many* failures (and deduplication across them) lives in the watcher. It holds no state a crash could lose: the ledger and the per-run checkpoints are files.
- **`load_failure` is the ingestion stage.** Given a `{repository, runId, attempt}` reference (never a credential) it fetches the failed job, its log, the pull request and the changed files, and returns the normalized `FailedCiRun`. That result is checkpointed like any stage output, so a resume after a crash during investigation **does not fetch from GitHub again**. Everything after it (investigator, planner, verifier, report, trust boundary) is the same code as in fixture mode.
- **Fixture mode is unchanged.** Without `--github` nothing GitHub-related runs or is created.

### What gets fetched (all `GET`)

| Data | Endpoint | If it is missing |
|---|---|---|
| Recent failed runs | `/actions/runs?status=failure&created=>=…` (paginated by `Link` header, oldest first) | n/a |
| The run attempt | `/actions/runs/{id}/attempts/{n}` | run is skipped if it is not a finished failure |
| Its jobs | `/actions/runs/{id}/attempts/{n}/jobs` | no failed job: run is skipped |
| The failed job's log | `/actions/jobs/{id}/logs` (redirect to storage; the token is **not** sent there) | expired or empty: run is skipped, since there is no evidence |
| Pull request | the run's `pull_requests`, else (for fork PRs) `/commits/{sha}/pulls`, then `/pulls/{n}` | `pullRequest: null` |
| Changed files | `/pulls/{n}/files`, or `/commits/{sha}` for a push or a PR that moved on since the run | `changedFiles: []`, source `unavailable` |

Normalization to schema 2 (`FailedCiRun`) **never invents data**: the PR, failed step and command are `null` when GitHub does not say (the step's *command* is not in the API, so it is always `null`); which job, step and PR were used is recorded; `source.kind` is `github-api` (a fixture file that claims it is rejected); and a long log keeps its last 1000 lines with the number of dropped lines recorded. The only transformation of log text is removing GitHub's per-line timestamp. If GitHub cannot say which files changed, the Fix Planner cannot scope a fix and **escalates** instead of attempting one. Only the first failed job is investigated; any others are listed in the report. The original schema 1 fixture (and old checkpoints) are still accepted and upgraded.

### Deduplication and recovery

- A workflow run is identified by `(repository, run id, attempt)`. A re-run that fails again has a new attempt and is investigated as a new failure; an attempt is never investigated twice.
- `runs/_state/github/<owner>__<repo>.ledger.json` records every attempt as `processing`, `completed`, `skipped` (can never be investigated: logs expired, no failed job) or `failed` (resumed on later polls, at most 3 failures). It is replaced atomically on every change, like the workflow checkpoints, and a corrupt ledger stops the watcher rather than risking a repeat.
- The Redline run id is derived from the repository, run and attempt (`gh-<repo>-<runId>-a<attempt>-<hash>`), so even a lost ledger cannot cause a second investigation: the finished run directory is found and not repeated.
- The ledger entry is written **before** work starts. After a kill, the next poll resumes `processing` entries first, even if they are older than the lookback window; the workflow resumes from its last checkpoint. A kill during polling loses nothing (the next poll lists again); a kill during `load_failure` re-ingests once; a kill during investigation does not re-ingest and asks the model once more at most.
- One watcher per repository: a lock file holds its pid. A lock left by a killed process is detected and taken over; a live one is refused.
- `runs/_state/github/<owner>__<repo>.watch.log.jsonl` is the timestamped watcher log (`watch.started`, `poll.started`, `poll.listed`, `run.started`, `run.completed` / `run.skipped` / `run.failed`, `poll.failed`, `github.request` …) for the unattended run; each failure also has its own `execution.log.jsonl`, checkpoints and morning report under `runs/gh-…/`.

### GitHub client behaviour

Each request has a 20 s timeout and up to 3 retries with exponential backoff and jitter for network errors, timeouts and 500/502/503/504. Rate limits (429, or 403 with `Retry-After`, `x-ratelimit-remaining: 0` or a "rate limit" message) are waited out when they clear within 60 s; a later reset is reported with its reset time instead. In `--watch` mode a rate limit, outage or timeout is logged and the watcher waits (until the reset, for a rate limit) and polls again; a rejected token (401), missing permission (403) or missing repository (404) stops it, because waiting cannot fix them. One investigation's GitHub calls share a 120 s deadline.

### Token permissions

Create a **fine-grained personal access token** (GitHub → Settings → Developer settings) with *Only select repositories* set to the one repository, and these **read-only** repository permissions:

| Permission | Level | Used for |
|---|---|---|
| Actions | Read-only | workflow runs, jobs, logs |
| Pull requests | Read-only | pull request title, author and changed files |
| Contents | Read-only | the files of a commit (pushes, fork PRs) |
| Metadata | Read-only | added automatically |

Grant nothing else, and no write permission of any kind. A classic token needs `repo` (which is broader and includes write access), so prefer a fine-grained one. If a permission is missing the error says so (`GITHUB_FORBIDDEN`) and the run is **not** skipped, so it is retried once the token is fixed.

### Running it (PowerShell)

```powershell
# 1. Configure. The token is read from the environment only, never from a flag or a file Redline writes.
$env:GITHUB_REPOSITORY = "your-user/your-test-repo"
$secure = Read-Host "GitHub token" -AsSecureString
$env:GITHUB_TOKEN = [System.Net.NetworkCredential]::new("", $secure).Password

# 2. Pick a model (local Ollama shown; or add --model-script fixtures/model-scripts/investigator-type-check.json for a key-free replay).
$env:REDLINE_INVESTIGATOR_MODEL = "ollama:qwen3:4b"
$env:REDLINE_INVESTIGATOR_TIMEOUT_MS = "600000"

# 3a. Poll once: investigate every new failed run of the last 24 h, then exit.
npm.cmd run spike -- --github

# 3b. Investigate one specific run (its newest attempt).
npm.cmd run spike -- --github --github-run 1234567890

# 3c. Watch continuously (Ctrl+C to stop; kill and restart safely at any time).
npm.cmd run spike -- --github --watch --poll-interval-seconds 300 --lookback-hours 24 --max-runs-per-poll 5
```

Exit codes in GitHub mode: `0` ok, `2` configuration or usage error, `3` an investigation failed (run the same command to resume it), `4` GitHub or state error. Run state is under `--runs-dir` (default `runs/`, git-ignored). Reports are at `runs/gh-…/morning-report.md`.

### Limits

- Only runs with conclusion `failure` are watched (not `timed_out`, `cancelled` or `startup_failure`), and the lookback filters on the run's *creation* time, so an old run that was re-run and fails again after the window is not seen (a `processing` or `failed` entry already in the ledger is still resumed).
- One failed job per workflow run is investigated; the rest are listed. Matrix or multi-job failures are not fanned out yet.
- A job log over 25 MB is refused, and only its last 1000 lines are kept (the investigator sees the last 400).
- Pull request descriptions, diffs and file contents are deliberately **not** fetched, to keep the untrusted input small; only titles, author logins and file names are. Log text and these names are still treated as untrusted data and are never instructions.
- GitHub masks secrets in job logs, but Redline stores the retained log lines in checkpoints and reports under `runs/`, so keep that directory private.
- The GitHub client has been tested only against a loopback fake of the API (plus a check of the real response shapes of a public repository); it has not yet been run with a real token against a live repository, because none was available during development. The first real run is the next thing to try, using a test repository you own.

## Environment

Copy `.env.example` to `.env` and fill in the settings you need: the model settings for a live investigator (see above), and `GITHUB_TOKEN` and `GITHUB_REPOSITORY` for the GitHub watcher. The SonarQube variables are placeholders: nothing consumes them yet. `.env` is git-ignored. Keep credentials and generated run artifacts local; do not commit secrets. Tests never read your model, key or token: they replay recorded replies, use a loopback fake of the GitHub API and other fake transports, and strip those variables from child processes.

## Directories

- `src/engine/` — the workflow, stages, checkpoint store and execution log; `src/engine/investigator/` is the Failure Investigator (prompt, schema, validation, model setup); `src/cli.ts` is the entry point.
- `src/github/` — the read-only GitHub client, ingestion (normalization), run discovery, the durable ledger, the single-watcher lock and the watcher loop.
- `fixtures/` — the sample failed-CI run and `model-scripts/` with recorded investigator replies.
- `tests/` — stage and planner unit tests, investigator tests with a scripted provider, GitHub client / ingestion / watcher tests against a loopback fake of the API (`tests/fake-github.ts`), in-process workflow tests, and recovery tests that kill and restart real processes, including during polling.
- `runs/` — local, ignored run artifacts; these may contain sensitive diagnostic data. Tests create and remove `test-*` runs here (set `REDLINE_KEEP_TEST_RUNS=1` to keep them); GitHub tests use temporary directories. GitHub state is under `runs/_state/github/`.

