# Redline

Redline is a proposed autonomous AI-powered CI recovery team for the Night Shift hackathon. Its name refers both to failing red CI checks and to the trust boundary between autonomous actions and changes requiring human approval.

## Intended architecture

1. Observe failed GitHub Actions workflows and gather diagnostic evidence.
2. Investigate failures and propose safe fixes using an Omega-powered team.
3. Delegate code changes to Tirion, subject to the appropriate human approval boundary.
4. Verify proposed changes with tests and, in the intended full workflow, SonarQube.
5. Record run artifacts and produce a morning report for human review.

The implemented **engine spike** is a seven-stage Omega workflow with checkpointed, crash-safe execution and a Failure Investigator agent. It accepts a fictional fixture or real failures fetched by the [read-only GitHub CI watcher](#github-ci-watcher-read-only), and gathers SonarQube intelligence read-only. For an eligible real failure, a human can authorize the exact plan and manually run the [direct Tirion repair flow](#repair-run-and-review-first-end-to-end-slice): Redline reproduces the failure in a disposable clone, invokes Tirion, checks the diff and runs local checks before presenting a proposal for human review.

The watcher does not automatically launch the repair. The direct worker runs as the current user, not under the stronger isolation proposed for the brokered design. Redline does not run SonarQube analysis on the repair, and does not apply the proposal to the authoritative repository, commit, push, open a pull request or merge. The separate [brokered-write architecture](#brokered-write-architecture-partly-implemented-worker-launch-and-acceptance-stay-disabled) remains incomplete and its worker acceptance remains disabled.

The spike follows the official [crash-safe workflow cookbook](https://docs.futureagi.com/docs/omega/cookbook/39-crash-safe-workflow) and uses the installed `@future-agi/omega-core` 1.5.0 APIs (`defineWorkflow`, `toolStep`, `AgentWorkflowRunner`, `resume`, `agent`, `createOmega`, `runJson`). See also the Omega [installation guide](https://docs.futureagi.com/docs/omega/get-started/installation/), [SDK and core reference](https://docs.futureagi.com/docs/omega/reference/sdk-api/), and [memory reference](https://docs.futureagi.com/docs/omega/reference/packages/memory/).

## Getting started

Requires Node.js 22.18 or later (TypeScript runs directly through Node's type stripping) and npm.

```sh
npm install
npm run typecheck   # tsc over src/ and tests/
npm run build       # emits dist/
npm test            # node --test over tests/**/*.test.ts
npm run test:coverage # writes coverage/lcov.info for SonarQube
```

Run `npm run dev` to watch and rebuild TypeScript during development.
The SonarQube workflow runs the coverage command on Node.js 24 and Windows before scanning, so the Windows-only tests contribute to coverage.  It uses a dedicated runner temp directory to avoid Windows short-path aliases. The optional installed-Tirion integration is disabled in CI.

On Windows PowerShell, if `npm` is blocked by the execution policy, use `npm.cmd` instead.

Repair operations use Git from `C:\Program Files\Git\cmd\git.exe` or `C:\Program Files (x86)\Git\cmd\git.exe` on Windows, and `/usr/bin/git` or `/bin/git` on POSIX. Process inspection uses Windows PowerShell at `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` or POSIX `/bin/ps`. Nonstandard installations are not searched on `PATH`; ensure these standard locations are administrator-managed and not writable by untrusted users.

## Engine spike

A single workflow, `redline-engine-spike`, runs seven stages. Each is an Omega tool step with one responsibility, and Omega takes a checkpoint after every stage.

| Stage | Responsibility |
|---|---|
| `load_failure` | The ingestion stage. Loads and validates a failed-CI run from the sample fixture (`fixtures/sample-failed-ci.json`) **or**, read-only, from the GitHub REST API, and returns the same normalized failure either way. Retried once by Omega (not at all for a bad token, a missing repository, or a run with nothing to investigate). |
| `investigate_failure` | Run the **Failure Investigator**, an Omega agent that reads the job log and returns a schema-validated diagnosis: category, confidence, root cause, evidence quoted from the log, recommended action, repair risk and whether a human must review. Retried once by Omega for transient causes only. |
| `localize_failure` | Deterministic, read-only, **no model**: relates the failing test files named in the log to the files the change touched, from the repository's own import statements (see [Failure localisation](#failure-localisation-test-to-source)). A repository that cannot be read is recorded as unavailable, never as "nothing related". |
| `gather_sonar_intelligence` | Read-only **SonarQube Cloud** findings for the failing pull request or commit (see [SonarQube intelligence](#sonarqube-intelligence-read-only)). It never fails the run for a SonarQube problem: a missing answer is recorded as such. |
| `plan_repair` | The **Fix Planner** (deterministic, separate from the agent) turns the diagnosis, the localization and the Sonar findings into a plan and applies the trust boundary: `attempt_fix`, `report_only` or `escalate`, with a risk level. Sonar and localization can only add information or make the plan stricter than the rules; neither relaxes a rule. |
| `verify_plan` | Dry-run verification: evidence still matches the log, scope stays within the pull request, every file in scope has a verified basis (`scope-basis`), the plan respects the trust boundary and what SonarQube said. No code or tests are run. |
| `write_morning_report` | Write `morning-report.md` and `morning-report.json`, including the diagnosis, the localization, the SonarQube findings, which model produced it, and how often the run was resumed. |

### Failure localisation (test to source)

A test runner reports the failing **test** file, not the implementation it imports, so the model (which may only name files that literally appear in the log) cannot name the source file a pull request broke. Localization closes that gap without weakening the log-evidence rule: it is a separate, deterministic path that never asks a model.

1. **Failing tests** come from the stored log: a test-looking path on a line that reports a failure (`FAIL`, `❯`, `×`, `not ok`) or in a stack frame, never a passing `✓`/`PASS` line. Runner-workspace prefixes are stripped; any other absolute path, `..`, backslash, control character or odd character is refused.
2. **Repository facts** are read at the failing commit with GET requests only: one `git/trees` call for the file list, then `contents` calls for the failing tests and the modules they import (at most 40 files, chains of at most 4 imports, 90 s in total). File text is scanned for imports and dropped; nothing but relationships is stored.
3. **Static import analysis** (a lexical scan that skips comments, strings, templates and regular expressions) finds `import … from`, `import "x"`, `import("x")`, `export … from` and `require("x")`. Type-only imports are erased and ignored. Relative specifiers resolve the way TypeScript does (`./x.js` → `x.ts`, extensionless, `index`, `.json`).
4. **Every changed file is classified**: `direct_import` (a failing test imports it itself, unambiguously) is **confirmed**; `indirect_import` (through other modules) and `ambiguous_import` (a specifier that could mean several files) are **candidates only**; the rest are listed as a changed test file, not source code, or with no demonstrated relationship. Each candidate keeps its provenance: the failing test, the log lines that name it, and the chain of imports (file, line, specifier, and the blob SHA that was read).

Only **confirmed** files can enter a plan's `expectedFiles`, only for a `test` failure, and all of them do, because several remain several. Indirect and ambiguous candidates are shown to the human but never unlock a repair, so `cannot-localise-failure` still applies to them, as it does when the analysis cannot run. Every other rule (protected paths, infrastructure, dependencies, low confidence, investigator-requested review) is applied exactly as before, to localized files too. `verify_plan` recomputes the basis of each file in scope (`log` or `test_import`) and fails a plan that claims a relationship the localization does not support, or a localization that does not hold together (broken chain, a candidate the change did not touch, a relationship that the chain contradicts).

**Limits:** package and path-alias imports (`@/x`, tsconfig `paths`), `vi.mock`/`jest.mock` and computed specifiers are not followed (the report counts the skipped imports); the repository is read at the run's head commit, not the merge commit a pull-request workflow actually builds; a failing test beyond the first five, or imports beyond the read budget, are noted as not analysed; a repository whose file list is too large for GitHub to return in one piece is reported as unavailable.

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
| `REDLINE_OLLAMA_FIRST_BYTE_TIMEOUT_MS` | `300000` | 1000–1800000 ms |

`REDLINE_OLLAMA_FIRST_BYTE_TIMEOUT_MS` is how long one request may wait for the model's first byte (Ollama sends nothing until it has read the whole prompt, which takes about two minutes on a CPU laptop). Omega's own default is 60 s, which is too short for a cold local model. It is passed to the provider, and each request is aborted when the attempt deadline passes, so a stalled request does not keep the server busy. If `REDLINE_INVESTIGATOR_TIMEOUT_MS` is shorter than this value, the start-up log warns that the deadline will win.

These are per-request limits, not guarantees of diagnosis quality. A response that reaches its token limit may be invalid and will fail validation or be retried. Larger context sizes use more memory; Ollama can truncate long prompts to fit, so size context appropriately for the input. The investigator deadline covers the complete attempt, including any schema-repair call and transport retries. The terminal prints investigator start, model request, response, failure and timeout progress without printing the prompt or credentials.

**Retries.** A transient failure (first-byte or idle timeout, dropped connection, server error, rate limit) is resent once inside the provider, then the whole attempt is repeated once by the workflow (2 workflow attempts, 2 s backoff with jitter); a failed run is also picked up again by a later watcher poll. Permanent failures (rejected key, missing model, invalid or unsupported reply, evidence not in the log) are not retried blindly. Every HTTP request to the model server is logged as `investigator.provider_request` with its outcome, failure category, whether it was retryable, the request it re-sent (`retryOf`), the backoff, the time to headers and first byte, the total time and the token counts; no prompt, header or response text is logged.

**Tokens.** `inputTokens` is Ollama's `prompt_eval_count`, `outputTokens` is `eval_count`, and `totalTokens` is their sum (the older `tokens` field equals `totalTokens`, so a value such as 8130 is mostly prompt, not generated text). A figure the server did not report is `null`, never guessed. Ollama can report a smaller `prompt_eval_count` when it reuses a cached prompt prefix. The log shown to the model is compacted (clean `##[group]` bodies and post-job cleanup are collapsed, entries are one line each, capped at about 10,000 characters), which roughly halved the prompt; evidence is still validated against the full log.

The morning report lists workflow attempts, model turns, requests sent and failed (by cause), requests resent inside the provider, total time in model requests, and tokens in successful responses.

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
- `execution.log.jsonl` — timestamped, per-process log: `process.started` (with the model used), `stage.started`, `stage.completed`, `stage.failed` (with an error code), `investigator.started` / `investigator.model_request` / `investigator.provider_request` / `investigator.model_response` / `investigator.model_failure` / `investigator.attempt_failed` / `investigator.timeout` / `investigator.completed`, `interrupt.*` and Omega workflow events.
- `morning-report.md` / `morning-report.json` — the handover.

A stage logs `stage.started` from inside its own execution, so the log shows what really ran. A completed stage never logs `stage.started` again after a restart, and the investigator's model is never called again once its diagnosis is checkpointed.

### Simulating an interruption

Hard-crash the process inside a stage (it SIGKILLs itself, with no cleanup), then run the same command again:

```sh
npm run spike -- --run-id demo --model-script fixtures/model-scripts/investigator-type-check.json --crash-during plan_repair
npm run spike -- --run-id demo --model-script fixtures/model-scripts/investigator-type-check.json
```

The second command prints `resumed from after_superstep checkpoint; completed [input, load_failure, investigate_failure, localize_failure, gather_sonar_intelligence], next [plan_repair]`. The first three stages are not executed again, so the model is not called again; `plan_repair` runs again because it was in flight when the process died.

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

Valid stages for `--crash-during`, `--crash-after` and `--hang-during`: `load_failure`, `investigate_failure`, `localize_failure`, `gather_sonar_intelligence`, `plan_repair`, `verify_plan`, `write_morning_report`. To replay a run from scratch, use a new `--run-id` or delete `runs/<run-id>`.

Other options: `--runs-dir <dir>`, `--fixture <file>`, `--help`. The runs directory must resolve inside the project directory, including through symbolic links; relative paths are resolved from the current directory. Exit codes: `0` success, `2` usage or configuration error (for example no model configured), `3` workflow failed (re-run the same command to resume from the failed stage), `4` unexpected or state error (for example a corrupt checkpoint, which Redline refuses to guess around).

### How the Failure Investigator works

- **An Omega agent, with no tools.** `agent({ tools: [], output: { schema } })` is run with `createOmega(...).runJson(...)`. Omega validates the reply against a strict JSON Schema, tolerates a Markdown fence, and makes one repair turn for malformed JSON. It diagnoses only: it cannot run commands, modify files, push code or create pull requests, because it is offered no tools at all. If the model asks for a tool anyway, the runtime denies it and Redline fails the investigation.
- **Logs are untrusted data.** The failure is sent as numbered, JSON-encoded lines between markers (`<` is escaped so log text cannot imitate a marker), with terminal colour codes stripped and only the last 400 lines of a long log sent. The system prompt says that nothing in the data is an instruction. The model's reply can never loosen the policy: the Fix Planner is deterministic code that can only make the outcome stricter (escalate, or raise the risk), and protected paths, dependency changes and infrastructure failures keep their fixed rules.
- **Evidence is checked against the real log.** Every cited line must exist in the log the model was shown and its quote must appear in that line, or the whole reply is rejected. A suspected file counts only if its path appears in the log; one that does not (typically the source file a failing test imports, which test runners never print) is kept apart as an *unverified hint*: the diagnosis is not thrown away, but the file is never evidence and never scope, and the report shows it as unverified. The stored evidence is the real log text, not the model's rendering. A non-`unknown` diagnosis needs evidence, `unknown` must ask for human review, and an infrastructure diagnosis cannot recommend a code repair. `verify_plan` re-checks all of this against the log.
- **No fabricated diagnosis.** A provider error, a timeout (default 60 s per attempt), malformed output, an unsupported or inconsistent reply, or invalid evidence fails the attempt. Omega retries the stage once, with backoff, for a transient cause (timeout, stall, dropped connection, server error); a rejected key (401/403), missing model, invalid reply or invalid evidence is not retried. If every attempt fails, the run stops with a `failed` checkpoint and **no diagnosis is stored**, and the next run asks the model again instead of reusing a bad answer.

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
                                                                          → investigate_failure → gather_sonar_intelligence → plan_repair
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
| Contents | Read-only | the files of a commit (pushes, fork PRs), and the file list and test/import files read by failure localization |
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
- Pull request descriptions and diffs are deliberately **not** fetched, and file contents are **not** given to the model or stored: only titles, author logins and file names reach it. The one exception is the read-only [failure localization](#failure-localisation-test-to-source) stage, which reads the failing test file and the files it imports to scan their import statements; the text is dropped after scanning. Log text and these names are still treated as untrusted data and are never instructions.
- GitHub masks secrets in job logs, but Redline stores the retained log lines in checkpoints and reports under `runs/`, so keep that directory private.
- The GitHub client was first tested against a loopback fake of the API and has since processed real failures of a repository the maintainer owns (`tashad19/dispatch-api`).

## Night Digest

After a monitoring session, generate a standalone HTML briefing from its existing local artifacts:

```powershell
node src/cli.ts --night-digest --runs-dir runs/six-hour-20261223-035829
```

Replace the directory with your session's runs directory, which must already exist inside the Redline project. The command writes `night-digest.html` there; it does not start a watcher, call a model, authorize a repair, or modify the input logs or morning reports. Re-running it replaces the previous digest with a deterministic rendering of the same evidence.

The digest uses watcher logs, per-run checkpoint and execution history, morning reports, and recorded repair proposals and decisions where available. Session times come from recorded watcher starts and stops; missing or incomplete records remain unavailable. A verified plan is not a repair, a main-branch Sonar baseline is not PR validation, and an approval is not an application or merge. Fixture and simulated activity are labeled separately. Watcher lookback can include failures from before the session.

The digest does not embed raw logs, Markdown, diffs or worker output, and filters common credential patterns and known environment values. This is **best-effort redaction, not a guarantee**: review the generated file before sharing it, and keep the original run artifacts private.

## SonarQube intelligence (read-only)

In GitHub mode Redline reads what **SonarQube Cloud** says about the failing change and uses it in the plan, the verification and the morning report. Redline only reads: every request is a `GET` of the Web API v1 (`Authorization: Bearer <SONAR_TOKEN>`), and it cannot change a project, a setting or a quality gate. It does not run an analysis and does not use the SonarQube data to prompt the model: Sonar text is untrusted data and only deterministic code (the planner, verifier and report) sees it.

### What is read, and how it is tied to the failure

| Endpoint | Used for |
|---|---|
| `GET /api/project_pull_requests/list` | Finds the failing pull request's analysis (key = PR number) and the commit SonarQube analysed. |
| `GET /api/project_branches/list` | Finds the branch's analysis, or the main branch for a labelled baseline. |
| `GET /api/qualitygates/project_status` | The quality gate (`OK`, `WARN`, `ERROR`, `NONE`) and its conditions, for the pull request or branch. |
| `GET /api/measures/component` | `bugs`, `vulnerabilities`, `code_smells`, `security_hotspots`, `coverage`, `duplicated_lines_density` and their `new_*` forms. A metric SonarQube did not report is shown as *not reported*, never as 0. |
| `GET /api/issues/search` | Open issues (severity, type, file, line, message), most severe first, paged 100 at a time up to 300. |

The analysis is chosen closest first and is **never** assumed: (1) the pull request's own analysis (`pullRequest=<n>`); (2) otherwise the branch's analysis (`branch=<name>`); (3) otherwise, only as a labelled baseline, the main branch. The report says which one it is and whether the analysed commit is the failing commit (`exact`), another commit (`different`) or not reported (`unknown`). A baseline, or an analysis of another commit, is shown but is never treated as the state of the failing change. For a branch or baseline, the issue search is narrowed to the files the change touches.

### Missing data is never a pass

Each part of the answer is `available` or `unavailable` with a reason code (`SONAR_UNAUTHORIZED`, `SONAR_FORBIDDEN`, `SONAR_NOT_FOUND`, `SONAR_RATE_LIMITED`, `SONAR_SERVER_ERROR`, `SONAR_NETWORK_ERROR`, `SONAR_TIMEOUT`, `SONAR_BAD_RESPONSE`, `SONAR_NO_ANALYSIS`). The overall status is `available`, `partial`, `unavailable`, `not_configured` (no Sonar settings) or `not_applicable` (sample fixtures, whose repository and pull request are fictional, are never looked up). A failed gate (`ERROR`) is different from unavailable data, and a project with no gate (`NONE`) is not a pass either. The stage records these states instead of failing the run, so a SonarQube outage still ends in a report that says what is missing.

### How it affects the decision

Sonar can only make a plan stricter, never unlock an action:

- `unavailable` data, an unreadable gate or issue list, or an issue list cut off at 300 → an attempted repair becomes an escalation (`sonar-unavailable` / `sonar-incomplete`).
- An open `VULNERABILITY` in a file the fix would change → escalation (`sonar-vulnerability-in-scope`).
- A failing gate of the change's own analysis, or a blocker/critical issue in a file the fix would change → repair risk at least `medium`, and a passing gate after the fix is a required verification.
- Baseline-only or other-commit data → reported, plus a required fresh analysis of the fix.
- `not_configured` / `not_applicable` → no effect on the plan, and the report says no assessment was made.

`verify_plan` recomputes this from the Sonar data (`sonar-consistency`), so a plan that ignores it fails verification. The report's *SonarQube* section shows the status, analysis (pull request, branch or baseline), gate and failing conditions, metrics, issues (as inert, fenced text) and a line on how Sonar affected the decision.

### Running it (PowerShell)

```powershell
$env:SONAR_TOKEN = "<token with Browse permission on the project>"
$env:SONAR_PROJECT_KEY = "tashad19_dispatch-api"
$env:SONAR_HOST_URL = "https://sonarcloud.io"   # optional; https://sonarqube.us or https://sonarqube.au for other regions
npm.cmd run spike -- --github --github-run <workflow-run-id> --model ollama:qwen3:4b
```

Set `SONAR_TOKEN` and `SONAR_PROJECT_KEY` together or not at all (only one is a configuration error). Requests have a 15 s timeout and up to 3 retries for transient failures (honouring `Retry-After` up to 30 s), and the whole stage has a 90 s deadline.

## Repair safety foundations

`src/repair/` contains the handoff, authorization and validation controls used by the direct repair flow, alongside foundations for the stronger brokered design. The seven-stage workflow writes a durable verified-plan handoff for real GitHub failures, and the CLI can record an explicit digest authorization. Authorization alone does not start a worker; the separately invoked `--run-repair` command does.

- **Handoff and authorization** (`handoff.ts`, `policy.ts`): `repair/handoff.json` captures the verified plan, failure identity, eligibility and a full-plan SHA-256 digest. The digest changes if any plan field changes. Export a handoff from an older finished checkpoint with `npm.cmd run spike -- --export-repair-handoff --run-id <run-id>`. Record approval with `npm.cmd run spike -- --authorize-repair <full-plan-digest> --run-id <run-id>`. The authorization is stored atomically in `repair/authorization.json`; it is not a worker launch or a repair ledger entry.
- **Scope** (`policy.ts`): only exact files that are not protected (tests, manifests, CI, tool configuration, agent instructions, secrets) may be authorized.
- **Worktree validator** (`validator.ts`, `snapshot.ts`): hashes every file in the worktree, tracked, untracked and ignored, and the git administrative files, and compares them with the baseline. Only the authorized files may change, and only in content. Any state it cannot fully read is `indeterminate`, which every caller treats as a failure.
- **Ledger** (`ledger.ts`): one atomically written, digest-protected record per repair, written before each action. A repair is launched at most once.
- **Recovery** (`recovery.ts`, `process-identity.ts`, `run-evidence.ts`): a deterministic decision from the ledger, process identity (pid, start time, command line), session metadata, the result file and JSONL stream, the guard audit and the validator. Unknown or inconsistent state escalates; no branch resumes a worker.
- **Guard, settings and launch** (`guard/`, `settings.ts`, `launch.ts`): Redline's own Tirion settings file, a fail-closed PreToolUse/PostToolUse hook with an audit, and a launch specification built and re-verified for the direct repair flow.

The direct coding worker is pinned to Tirion's `github_copilot` provider profile and `gpt-6-luna`, independently of the Qwen investigator. Redline generates a dedicated model profile and requires explicit CLI overrides. A short Tirion request reported Luna in its provider-request record but returned `effective_model: null` and an incomplete outcome; this does not prove that the record is exhaustive or independently trustworthy. Recovery for the stronger brokered design rejects missing, null, malformed or mismatched effective-model evidence and escalates even an otherwise complete run because request completeness and evidence integrity cannot currently be established. New settlements are disabled, including rejected dispositions; recovery records its decision without settling. A pre-existing settled acceptance remains in its ledger but is not advertised as trusted. These checks cannot prevent a provider from charging for an unexpected route before evidence is inspected.

**The stronger brokered worker remains NO-GO for production use.** The direct flow launches Tirion as the current user, but does not provide the separately protected evidence supervisor required by the brokered design. The result file, JSONL stream, hook audit and session metadata do not become trustworthy merely because their paths are outside the worktree. Tirion and its hooks can share a user identity, and other processes with that identity may modify the files; stable reads and unkeyed hashes do not establish authorship. Windows ACLs granting access to that same identity are not a separation boundary. The direct flow does not establish protection against reparse-point replacement, hard links, alternate data streams, concurrent modification or hook-audit forgery.

Before the brokered design can accept a worker result, a separately isolated supervisor must own evidence storage and receive records through a channel unavailable for worker forgery. On Windows this requires independently verified identities and DACLs, handle-based file access with reparse-point and final-path checks, appropriate delete/share protections, and explicit handling of alternate streams and races. A separately protected, exhaustive provider-request observation mechanism is also needed; neither Tirion's self-reported request array nor a count in the same result is independent corroboration. Its completeness and served-model semantics must be verified for the installed Tirion/provider combination. Until those controls are implemented and independently reviewed, brokered acceptance remains disabled; escalations are recorded without settling the ledger. The direct flow's `ready_for_review` status is a proposal for human review, not a claim that these stronger guarantees are met.

### Brokered-write architecture (partly implemented; worker launch and acceptance stay disabled)

**Implemented** (Windows only; `native/RedlineWin.cs` is compiled on demand by the .NET Framework `csc.exe` that ships with Windows, so no extra dependency is needed):

| Component | What it does |
| --- | --- |
| `native/RedlineWin.cs`, `src/repair/winnative.ts` | Handle-based file operations: every directory under the root is opened without following reparse points, held without delete sharing, and checked against its final path (exact on-disk case, no 8.3 aliases); the target must be a regular single-link file with only its default data stream. In-place replacement under an exclusive write handle that re-verifies the baseline hash and file identity through that same handle, hashes the replacement bytes it actually reads, and saves the pre-image first. AppContainer launch (no capabilities) inside a kill-on-close Job Object with no breakaway, an active-process limit and a memory limit. ACL protect/grant/dump. |
| `src/repair/sandbox.ts` | Per-repair layout: a `supervisor/` directory whose DACL is exactly the supervisor's user, SYSTEM and Administrators (inheritance cut, read back and checked by `supervisorExposure`); a read-only `snapshot/`; a writable `scratch/` copy and `home/` for the container's package SID; a `runtime/` directory. The snapshot is read through the helper, secret-like paths are excluded, and its manifest is the supervisor's trusted baseline. The worker environment is a fixed minimum; credential-like names are refused. |
| `src/repair/harvest.ts` | Pull model: after the worker and all descendants are gone, the supervisor compares the scratch tree with its manifest and reads each authorized file through the helper. Any added, deleted, retyped or out-of-scope-modified entry, reparse point, hard link or alternate stream on an authorized file voids the whole run. |
| `src/repair/broker.ts`, `src/repair/broker-journal.ts` | Journaled `received -> validated -> staged -> apply_intended -> applied -> verified` (plus `rejected`, `rolled_back`, `escalated`). Destination, baseline hash and file identity come only from the supervisor's authorization and snapshot. Idempotent by content-derived proposal id, one proposal per file, line and file budgets, rollback of earlier members of a batch, and a recovery matrix that adopts only provably completed writes, restores torn writes from the pre-image, rolls back partial batches and escalates everything else. The journal is an atomic, hash-chained file written before each action. |
| `src/repair/supervisor.ts` | The whole path for one attempt (snapshot, journaled launch intent, container run, journaled exit, harvest, broker). One launch per repair: environments and journals are never reused. `accepted` is the literal `false` and the open blockers are listed in every result. |
| `src/repair/broker-evidence.ts`, `src/repair/recovery.ts` | Read-only broker-journal evidence for recovery (`brokerJournalPath`). A corrupt journal, an unrecorded worker exit, an unresolved apply or any escalation/rollback sends the repair to a human; a clean journal adds a reason that says it is not an acceptance. The ledger schema is unchanged. |

**Demonstrated by real-OS tests** (`tests/win-native.test.ts`, `tests/repair-sandbox.test.ts`, `tests/repair-broker.test.ts`, `tests/repair-worker-pipeline.test.ts`): a program inside the AppContainer is denied (`EPERM`/`EACCES`) every read, write, delete, ADS, hard-link and junction attempt against supervisor storage, the authoritative worktree, `.git` and the user's profile; it cannot connect to a loopback listener, an external address or DNS; it starts with none of the supervisor's credentials; descendants (including a detached grandchild) are terminated with the job; a fork bomb is capped; a runaway is killed at its deadline; killing the supervisor with SIGKILL also ends the worker. The helper rejects ADS, hard links, junction/symlink ancestors, case and 8.3 aliases and sharing violations, and a concurrent directory swap never redirected a write. The broker is killed (SIGKILL, no cleanup) at every transition and during every journal publication and then recovers exactly once; a helper killed mid-write is restored byte-for-byte from the pre-image.

**Credential, network and request-evidence gateway** (`src/repair/gateway/`, `src/repair/worker-signin.ts`, `src/repair/container-launch.ts`; Windows tests in `tests/gateway*.test.ts`). This addresses the three blockers by using only documented Tirion features: its `--enterprise-domain` sign-in (so its GitHub and Copilot hostnames are configurable), `HTTPS_PROXY`, and `TIRION_CA_BUNDLE`.

| Component | What it does |
| --- | --- |
| `gateway/x509.ts` | Dependency-free ECDSA P-256 certificate generation. The CA key lives only in supervisor memory and carries a *critical name constraint* limiting it to the gateway's own domain (verified with Node's TLS stack and OpenSSL), so a leaked CA certificate cannot vouch for a real site. |
| `gateway/gateway.ts`, `policy.ts` | A CONNECT-only loopback proxy that terminates TLS for exactly three names. It serves the device sign-in and token exchange with **placeholder** credentials it mints itself, forwards only `/models` (filtered to the pinned model) and `/chat/completions` (or `/responses`) for exactly `gpt-6-luna`, and refuses every other host, port, path, method and model. It enforces a request budget and size/connection limits, aborts a stream the moment the provider reports a different served model, and never forwards the worker's credentials upstream. |
| `gateway/upstream.ts` | The real provider side: the long-lived GitHub token is read by the supervisor only, exchanged for a short-lived Copilot token using the worker's own client identity, and used against an API host validated to be inside `githubcopilot.com` (no redirects). It is only ever pointed at GitHub by an explicit, approved live run; every test uses an injected transport. |
| `gateway/journal.ts`, `evidence.ts` | A supervisor-owned hash-chained journal written *before* each exchange is forwarded, and an assessor that treats a missing close, an unmatched start, a violation, a wrong or missing served model, a malformed or truncated journal, or a worker request count that disagrees with the gateway's as **not corroborated**. The provider's own request id is recorded when present. |
| `worker-signin.ts` | A supervisor-side step that signs the worker's Tirion home in against the gateway, leaving only placeholder credentials in it. |
| `container-launch.ts` | A strictly verified container launch specification (`--in-process`, `--shell-sandbox external`, `fail-on-ask`, pinned provider and model, no credential-like variables, home inside the worker's own directory). |
| `winnative` `pipe-serve` / `worker-init` | A named pipe whose DACL grants only the supervisor's user and the worker's package SID (no right to create instances), bridged to the gateway, plus an in-container loopback relay. Round trip from a capability-free AppContainer: 14 ms, no capability, no administrator rights, no loopback exemption. |

**Observed with the real installed Tirion 0.5.0 and a scripted provider (no credential, no real host, no cost):** it signs in against the gateway's fake enterprise domain, trusts only the gateway CA, honours the proxy for every call (its `models.dev` lookup was refused and recorded, and it carried on), completes a headless run, and reports `effective_model: "gpt-6-luna"`. It reported 1 provider attempt; the gateway independently journaled 1 started and 1 completed exchange, served model `gpt-6-luna`. The worker's home held only `gho_` / `rlgw_` placeholders; the user's real Tirion credential files were untouched; canary `GITHUB_TOKEN` and `SONAR_TOKEN` values reached neither the provider nor the worker's output.

**The blocker this exposed: the installed Tirion cannot run inside the AppContainer.** Tirion creates its private state (`state\`, `workspaces\`, `cache\`, and every credential file) with a protected, user-only DACL. An AppContainer's access check must *also* pass for its package SID, so it cannot reopen what it just created (`could not resolve storage path ...\workspaces: Access is denied`). Nothing in Tirion's documentation or help offers a way around its own storage hardening, and signing in inside the container fails for the same reason (the credential rename). `tests/tirion-gateway.integration.test.ts` records this as a known limitation so a future Tirion release that fixes it is noticed. Consequences: the container boundary is real and tested, but it does not currently host Tirion; the gateway and broker still work with an unconfined, supervisor-run Tirion, but then **no OS mechanism forces Tirion's traffic through the gateway or confines its reads and writes**, so provider-request completeness rests on Tirion honouring its documented proxy setting and is not established at the OS level.

**Not demonstrated, or blocked** (brokered worker launch and acceptance therefore stay disabled):

1. **The worker process is not OS-confined.** See above. This needs an explicit decision, not a silent workaround.
2. **The gateway has not been run against the real Copilot service.** Its real upstream code path is tested only through an injected transport. The provider's served-model naming (exact `gpt-6-luna` versus a dated alias) and which endpoint `gpt-6-luna` uses (`/chat/completions` or `/responses`) are unobserved; the gateway fails closed on a mismatch. One approved, minimal live call would settle both.
3. **No separate principal.** This host is Windows 11 Home and unelevated. The AppContainer separates the *worker* from supervisor storage; any other process running as the same user still can, and the tests include one that does so (a documented limitation, not a bug). The gateway journal and the broker journal are unkeyed chains for the same reason.
4. **Tirion has no proposal client**, so the design pulls from the scratch copy after the worker has exited instead of accepting pushed proposals. The secured pipe and relay now exist if a push channel (for example an MCP tool) is wanted later, but client authentication beyond the pipe's DACL does not.
5. **In-place replacement is not crash-atomic.** A rename-over replacement cannot bind the final name to the verified file without a delete-share lock, so the broker writes under an exclusive handle and compensates with the pre-image and journal. An interrupted write is detected and restored, never silently kept.
6. **The independent post-repair validation runner** (reproduction, tests, typecheck, lint, Sonar in a credential-free environment) is not integrated into `supervisor.ts`.
7. **The container can create junctions** inside its scratch (a worker-created junction is rejected by the harvest, and a junction to an outside target planted after exit is rejected too). It cannot create file symlinks (`EPERM`).

Options for the blocked worker boundary, each of which changes an established decision and so needs your explicit approval: **(a)** run the real Tirion supervisor-side behind the gateway, the broker and Tirion's own Windows process container for shell commands (`--shell-sandbox required`), with a Job Object for containment, and describe the result honestly as *not* OS-confined for Tirion's own file tools and network; **(b)** the same, plus a Low-integrity token for Tirion, which gives OS-enforced *write* confinement (it could not modify the authoritative tree, ledger, evidence or audit even if its own permission engine failed) and works with Tirion's DACLs, but leaves reads and network open; **(c)** an elevated one-time setup (a dedicated local account with a firewall rule, which makes Tirion's own DACLs coherent and allows OS-level egress control) on a host where that is permitted; **(d)** a Tirion release that tolerates a container.

Run the Windows tests: `node --test --test-concurrency=1 tests\win-native.test.ts tests\repair-sandbox.test.ts tests\repair-broker.test.ts tests\repair-worker-pipeline.test.ts tests\repair-broker-evidence.test.ts tests\gateway.test.ts tests\gateway-x509.test.ts tests\tirion-gateway.integration.test.ts` (set `TEMP`/`TMP` to a scratch directory to keep their temporary files inside the project; the Tirion integration test is opt-in and is skipped when Tirion is absent or `REDLINE_TIRION_INTEGRATION=0`).

The full target design follows. Its status is the table above; items not listed there as implemented remain requirements, not guarantees.

The intended production flow is:

```text
verified plan + explicit human authorization
    -> trusted supervisor and private journal
    -> restricted Tirion + read-only repository view
    -> authenticated, bounded local proposal channel
    -> broker reauthorization + identity/baseline checks
    -> journaled replacement in a broker-owned repair workspace
    -> independent validation and human review
```

The design requirements below are the target, not implemented guarantees:

1. **Supervisor and identities.** A supervisor under a distinct Windows service identity owns the journal, evidence, broker workspace and their parent directories. The worker runs under a separately restricted identity/AppContainer, with an explicit environment and no inherited sensitive handles, GitHub or Sonar credentials, writable authority over those locations, or access to the user's main worktree. Explicit DACLs and owners must be checked against the actual worker token, including group SIDs; merely denying the AppContainer SID or moving files outside a worktree is insufficient. Administrators, SYSTEM and a compromised supervisor are outside this boundary. GitHub information, if needed, is supplied read-only by the supervisor; the worker gets no GitHub write capability.
2. **Worker and channel.** Before any integration, verify that installed Tirion can produce proposals without directly writing the repair workspace. A local named-pipe server would use an explicit security descriptor, reject remote clients, authenticate the connecting token and bind it to the supervised invocation. Avoid default pipe ACLs and `FILE_GENERIC_WRITE`, which also grants pipe-instance creation rights. Enforce frame, rate, cumulative byte and time limits before allocation. Worker messages and tool-call identifiers are untrusted; only the supervisor can append authoritative receipt and decision events. The proposal ID is an idempotency key, not an authentication credential.
3. **Broker authorization.** The broker reloads protected authorization and trusted baseline metadata, rechecks the verified plan, requires an exact case-sensitive approved spelling and independently checks path, file type, volume/file ID, hard-link count, content hash and streams. It rejects additions, deletions, renames, device names, ADS, unexpected streams, reparse points and any mismatch. Native handle-based traversal must protect *every* path component, not just the final file; lock down directory mutations, inspect reparse attributes and final paths, and recheck identities through handles. Do not follow a string-path validation with an unprotected path-based write.
4. **Application and recovery.** Initially support one replacement per repair. Persist and flush an intent keyed by repair and proposal ID before staging; identical retries return the recorded outcome, while ID reuse with different content fails. Create the staged file on the same volume in a supervisor-only directory, flush and revalidate it, then use a Windows replacement mechanism only after its race, metadata and failure semantics are demonstrated. Flush the outcome and audit before reporting success. On restart, inspect the protected journal and actual file identities/content; any partial, conflicting or missing state escalates without accepting or replaying blindly. `ReplaceFileW` alone is not proof of atomic durable recovery: it has documented partial-failure cases, merges metadata/streams and does not support its write-through flag.
5. **Evidence and model requests.** Only the supervisor writes authoritative process, lifecycle, broker and validation records; worker stdout, JSONL, result and hook events are explicitly untrusted inputs. A restricted provider gateway is only a candidate: Tirion compatibility, credential mediation without exposing the GitHub or Sonar credentials, egress denial, exhaustive observation, provider-authenticated served-model semantics, retries and crash accounting must all be demonstrated. A TLS tunnel or a worker-reported request count does not meet that requirement. No unrestricted network, paid fallback or model change is authorized. If the required evidence cannot be obtained, acceptance remains disabled.
6. **Lifecycle and independent validation.** Create the worker suspended, assign it to a restrictive Windows Job Object before execution, and set kill-on-close with no breakaway; separately address process creation paths not inherited into the job. Verify token, job membership, handles, timeout and descendant termination. A crash or uncertain identity escalates and never starts a duplicate worker automatically. Reproduce the failure before any proposed repair and, after an applied replacement, independently inspect tracked, staged, untracked, ignored and protected files and run affected tests, full tests, typecheck, lint and applicable Sonar checks using a separately restricted credential-free runner. Missing or ambiguous evidence means no acceptance.

Windows validation must include real separate-identity DACL tests, parent-directory and handle races, hard links, junctions and other reparse points, ADS, case aliases, child-process escape attempts, evidence tampering, broker crash injection at every persistence boundary, and replay after restart. Passing unit tests is not a substitute. Human approval is required for consequential actions; there is no automatic commit, push, PR or merge.

GitHub Copilot usage consumes credits and may incur charges depending on the plan and budget. See [GitHub's model pricing](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing); set a spending budget on the GitHub account if needed. No model or cost limit in this code guarantees a maximum bill.

Run `npm.cmd test` to exercise them; the tests use temporary repositories, fake processes and sessions, and only ever signal processes they start themselves.

## Repair run and review (first end-to-end slice)

This is the part that actually invokes Tirion. It is deliberately simpler than the brokered/container design above (which stays disabled): it runs the installed Tirion CLI as the current Windows user in a disposable clone, and says so in every proposal.

```powershell
# 1. A finished GitHub run (see above), then the handoff and your authorization of that exact plan digest:
npm.cmd run spike -- --export-repair-handoff --run-id <run-id>
npm.cmd run spike -- --authorize-repair <full-plan-digest> --run-id <run-id>
# 2. The repair: clone at the failing commit, reproduce, run Tirion, capture the diff, run lint/typecheck/test, write the proposal.
npm.cmd run spike -- --run-repair --run-id <run-id> [--repo-path ..\dispatch-api] [--repair-deadline-seconds 900]
# 3. Review: a loopback page with the diff, test output, Sonar scope and Approve / Reject buttons (or --decide-repair approved|rejected).
npm.cmd run spike -- --review-repair --run-id <run-id>
```

What `--run-repair` does (`src/repair/direct-run.ts`): requires the verified handoff and its recorded authorization; reads only the authoritative clone (`--repo-path`, default `../<repository name>`), whose HEAD, status and refs are fingerprinted before and after; builds a clone under `runs/<run-id>/repair/attempts/<attempt>/worktree` at the failing commit, with no remote and the dependencies copied beside it; runs `npm test`, `npm run typecheck` and `npm run lint` on the unmodified clone to reproduce the failure (no worker is started if `npm test` does not fail); then launches Tirion through the existing `buildWorkerLaunch` (provider `github_copilot`, model `gpt-6-luna` pinned and verified, `--shell-sandbox required`, `fail-on-ask`, no subagents or memory, allowlisted environment with no GitHub, Sonar or model keys, Redline guard hooks limiting edits to the plan's file and commands to npm test/typecheck/lint and git status/diff). Afterwards it validates the worktree against its baseline (only the approved file may change), captures the real `git diff`, re-runs the three checks on the modified copy, and writes `proposal.json`, `proposal.html`, `proposal.md` and `proposal.patch`. A failed, empty or out-of-scope repair still produces a proposal that says so.

Honest limits: the worker is not OS-confined beyond Tirion's own shell sandbox and the guard hooks (the Stage 1 service-account isolation is not used). Sonar data is whatever the investigation read: a main-branch baseline is labelled as such and the repair itself is never analysed by SonarQube. Approval only records a decision (`decision.json`, bound to the proposal digest); Redline never applies, commits, pushes or merges. Approval is refused unless the proposal is `ready_for_review` (change captured, failure reproduced before, all checks pass after, authoritative repository unchanged, no worker-evidence problems).

## Environment

Copy `.env.example` to `.env` and fill in the settings you need: the model settings for a live investigator (see above), `GITHUB_TOKEN` and `GITHUB_REPOSITORY` for the GitHub watcher, and `SONAR_TOKEN`, `SONAR_PROJECT_KEY` and optionally `SONAR_HOST_URL` for SonarQube intelligence. `.env` is git-ignored. Keep credentials and generated run artifacts local; do not commit secrets. Tests never read your model, key or token: they replay recorded replies, use loopback fakes of the GitHub and SonarQube APIs and other fake transports, and strip those variables from child processes.

## Directories

- `src/engine/` — the workflow, stages, checkpoint store and execution log; `src/engine/investigator/` is the Failure Investigator (prompt, schema, validation, model setup); `src/cli.ts` is the entry point.
- `src/github/` — the read-only GitHub client, ingestion (normalization), run discovery, the durable ledger, the single-watcher lock and the watcher loop.
- `src/sonar/` — the read-only SonarQube client, endpoint wrappers, analysis association (`intel.ts`), the policy that turns findings into plan constraints (`assess.ts`) and the report section.
- `src/repair/` — the direct repair and review flow and the safety foundations for the stronger brokered design; `src/repair/guard/` contains the Tirion hooks.
- `fixtures/` — the sample failed-CI run and `model-scripts/` with recorded investigator replies.
- `tests/` — stage and planner unit tests, investigator tests with a scripted provider, GitHub and SonarQube client / association / policy tests against loopback fakes (`tests/fake-github.ts`, `tests/fake-sonar.ts`), in-process workflow tests, and recovery tests that kill and restart real processes, including during polling.
- `runs/` — local, ignored run artifacts; these may contain sensitive diagnostic data. Tests create and remove `test-*` runs here (set `REDLINE_KEEP_TEST_RUNS=1` to keep them); GitHub tests use temporary directories. GitHub state is under `runs/_state/github/`.

## License

Redline is licensed under the [MIT License](LICENSE).

