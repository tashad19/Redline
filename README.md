# Redline

**An autonomous overnight CI investigation and repair system for the Night Shift hackathon.**

Redline watches GitHub Actions, investigates failed runs with Omega and a live model, localizes likely source files, gathers SonarQube intelligence, creates a bounded repair plan, and can run Tirion in a disposable repository clone. Every repair stays behind an explicit human-review boundary: Redline records approval or rejection, but it does not commit, push, open a pull request, or merge changes.

Redline is MIT licensed.

## What is implemented

| Capability | Current state |
|---|---|
| GitHub Actions monitoring | Polls failed workflow runs and can watch continuously. Uses a persistent ledger and restart-safe Omega runs. |
| Omega investigation | Runs a no-tools Failure Investigator agent backed by a local or hosted model. |
| Failure localization | Relates failing test files to changed source files through deterministic import analysis. |
| SonarQube Cloud intelligence | Reads PR, branch, issue, measure, and quality-gate information for investigation and repair planning. |
| Bounded repair planning | Creates a deterministic, scope-limited plan and independently verifies it against the failure evidence. |
| Repair authorization | Requires a verified plan digest before a repair can be run. |
| Tirion coding worker | Invokes the real Tirion CLI with a pinned provider/model, isolated work order, restricted permissions, timeout, and result capture. |
| Disposable repair workspace | Clones the repository, reproduces the failure, captures the diff, and runs lint/typecheck/tests in the modified copy. |
| Human review | Generates JSON, Markdown, and HTML proposals with approve/reject controls in a loopback-only review page. |
| Recovery evidence | Writes timestamped JSONL logs and atomic Omega checkpoints; can resume completed Omega stages. |
| Night digest | Generates a read-only HTML summary from existing watcher, run, and proposal evidence. |

## How it works

```text
GitHub Actions failure
        |
        v
GitHub ingestion + normalized failure evidence
        |
        v
Omega workflow
  1. Load failure
  2. Investigate with Qwen/Ollama or another Omega model
  3. Localize failing tests to source files
  4. Gather SonarQube intelligence
  5. Create a bounded repair plan
  6. Verify the plan
  7. Write the morning report
        |
        v
Verified repair handoff + explicit human authorization
        |
        v
Disposable clone
        |
        v
Real Tirion CLI
  github_copilot / gpt-6-luna
        |
        v
Diff capture + scope validation + lint/typecheck/tests
        |
        v
Human repair proposal
        |
        v
Approve or reject
```

Approval records a decision only. It does not apply the patch to the authoritative repository.

## Omega workflow

The Omega workflow is sequential:

| Stage | Responsibility |
|---|---|
| `load_failure` | Load a fixture or real failed GitHub Actions run. |
| `investigate_failure` | Ask the Omega Failure Investigator to diagnose the failure from the CI log. |
| `localize_failure` | Match failing tests to likely changed source files using repository import graphs. |
| `gather_sonar_intelligence` | Read SonarQube PR, branch, or main-branch baseline evidence. |
| `plan_repair` | Build a deterministic repair plan within protected-path and risk rules. |
| `verify_plan` | Recompute evidence, scope, localization, Sonar, and trust-boundary requirements. |
| `write_morning_report` | Persist Markdown and JSON reports with actual workflow and recovery evidence. |

The workflow runner is `AgentWorkflowRunner`; `agents: []` is used because the stages are registered Omega tool steps rather than a team of autonomous agents handing work between themselves. The Failure Investigator is one Omega agent with no tools.

The investigator may read the CI log and produce a schema-validated diagnosis. It cannot execute commands or modify files. The fixed Fix Planner applies the trust policy after investigation.

## Repair flow

The direct repair path is a real implementation, not a mocked coding loop.

1. Export a repair handoff from a finished Omega run.
2. Verify the handoff digest and authorize the repair.
3. Clone the failing repository into a disposable workspace.
4. Reproduce the failure and run before-checks.
5. Launch Tirion with:
   - provider `github_copilot`
   - model `gpt-6-luna`
   - `--shell-sandbox required`
   - `--access manual`
   - `--prompt-permission-mode fail-on-ask`
   - `--no-subagents`
   - `--no-memory-auto-save`
6. Capture stdout, stderr, JSONL result, guard audit, exit status, timeout, and duration.
7. Compare the modified clone against the baseline and verify that changes remain within the approved scope.
8. Run lint, typecheck, and tests on the modified clone.
9. Generate the repair proposal and diff.

Tirion runs as the current user in the disposable clone. It is not OS-confined by the separate AppContainer/Job Object architecture described in `src/repair/` and `native/RedlineWin.cs`. Tirion's shell-sandbox and Redline settings/guard hooks are enforced, but the current hackathon MVP does not claim the stronger brokered isolation boundary.

## Safety boundary

Redline intentionally separates analysis, coding, verification, and decision-making:

- The Failure Investigator has no tools.
- Repair scope is digest-bound and verified against the plan.
- Protected files and infrastructure/dependency changes are denied.
- The worker operates on a disposable clone.
- The authoritative repository fingerprint is checked while the repair is running.
- Worker exit status, result outcome, evidence completeness, diff scope, and before/after checks must all agree before a proposal is marked ready.
- Human approval records a decision; it never performs repository mutation.

Sonar findings can strengthen or block a repair plan. They do not relax the other safety rules.

## Running the engine

### Requirements

- Node.js 22.18 or later
- npm
- Git
- Optional: Ollama for a local investigator
- Optional: GitHub token and repository settings for live CI monitoring
- Optional: SonarQube Cloud token/project settings for live Sonar evidence
- Optional: installed Tirion and a provider credential reference for end-to-end repair

Install dependencies:

```powershell
npm install
npm run typecheck
npm run build
npm test
```

The Sonar CI workflow runs build, typecheck, tests with coverage, and SonarQube analysis on Windows. The optional real Tirion integration is disabled in CI.

Run-data paths, including `--runs-dir`, must resolve within the project. Symlinks within that boundary are allowed, but escapes are rejected. These checks do not protect against concurrent filesystem replacement.

### Run with a local fixture

```powershell
# Ollama
ollama pull qwen3:4b
$env:REDLINE_INVESTIGATOR_MODEL = "ollama:qwen3:4b"
npm.cmd run spike -- --run-id local-demo
```

For a replayed model response that makes no external model request:

```powershell
npm.cmd run spike -- --run-id scripted-demo --model-script fixtures/model-scripts/investigator-type-check.json
```

Every run is persisted under `runs/<run-id>/`.

### Use GitHub Actions

```powershell
$env:GITHUB_TOKEN = "<read-only GitHub Actions/Pull requests token>"
$env:GITHUB_REPOSITORY = "owner/repository"

# Investigate one run
npm.cmd run spike -- --github --github-run 50980797063 --model ollama:qwen3:4b

# Watch continuously
npm.cmd run spike -- --github --watch --model ollama:qwen3:4b
```

The watcher is read-only. Its ledger prevents duplicate investigation of the same run/attempt, and its in-flight entries can be resumed after a restart.

### Demonstrate Omega recovery

```powershell
npm.cmd run spike -- --run-id recovery-demo --model-script fixtures/model-scripts/investigator-type-check.json --crash-during plan_repair
npm.cmd run spike -- --run-id recovery-demo --model-script fixtures/model-scripts/investigator-type-check.json
```

The second process resumes from Omega's checkpoint. Completed stages are not repeated.

### Run a repair

From a completed Omega run that contains a verified plan:

```powershell
npm.cmd run spike -- --export-repair-handoff --run-id local-demo
npm.cmd run spike -- --authorize-repair <full-plan-digest> --run-id local-demo
npm.cmd run spike -- --run-repair --run-id local-demo --repo-path C:\path\to\repository
npm.cmd run spike -- --review-repair --run-id local-demo
```

The repair command requires:

- a valid verified-plan handoff and matching authorization;
- a local Git repository for the failing repository;
- an installed Tirion executable;
- Tirion provider credentials already available through Tirion's own settings.

Optional overrides:

```powershell
npm.cmd run spike -- --run-repair `
  --run-id local-demo `
  --repo-path C:\path\to\repository `
  --tirion-path C:\path\to\tirion.exe `
  --tirion-user-settings C:\path\to\user-settings.toml `
  --repair-deadline-seconds 900
```

The output includes readiness, worker status, test summary, proposal path, HTML report, and Markdown report.

### Review or decide locally

```powershell
npm.cmd run spike -- --review-repair --run-id local-demo
npm.cmd run spike -- --decide-repair approved --run-id local-demo --note "Reviewed"
npm.cmd run spike -- --decide-repair rejected --run-id local-demo --note "Rejected"
```

The review server listens only on loopback. A decision is persisted with its timestamp and note. It does not modify source.

### Generate a night digest

```powershell
npm.cmd run spike -- --night-digest --runs-dir runs\gh-dispatch-api-50854723871-a1-d7ef77
```

This writes `night-digest.html` from existing evidence without starting a model or worker.

## SonarQube

Redline can read SonarQube Cloud findings for:

- the failing pull request;
- the failing branch;
- the main branch as an explicitly labeled baseline.

Sonar evidence affects repair planning but never by itself proves that repaired code is healthy.

Configure SonarQube Cloud read-only access with:

```powershell
$env:SONAR_TOKEN = "<browse token>"
$env:SONAR_PROJECT_KEY = "tashad19_Redline"
$env:SONAR_HOST_URL = "https://sonarcloud.io"
npm.cmd run spike -- --github --github-run <run-id> --model ollama:qwen3:4b
```

Set Sonar variables together or leave both unset. Missing, partial, or unavailable data is reported as unavailable; it is never counted as a pass.

### Current Sonar scope

The current repair proposal shows:

- PR/branch findings when they are available;
- main-branch baseline findings when no relevant PR/branch analysis exists;
- a warning when the analysis commit differs from the failing commit.

The direct repair path does not yet trigger and validate a new post-repair Sonar analysis. Redline therefore does not describe the repair's quality gate as passing until post-repair Sonar evidence is present.

## Project structure

```text
src/
  cli.ts                  Command-line entry point
  engine/                 Omega workflow, investigator, checkpoints, and reports
  github/                 Read-only GitHub ingestion and watcher
  localize/               Test-to-source import localization
  sonar/                  SonarQube read-only API and intelligence
  repair/
    cli.ts                Repair and review commands
    direct-run.ts         Real disposable-clone Tirion repair
    launch.ts             Pinned Tirion launch specification
    handoff.ts            Verified-plan handoff and authorization
    review.ts             Proposal and human decision server
    broker.ts             Experimental brokered-write foundation
    sandbox.ts            Experimental Windows isolation layout
    winnative.ts          Windows native primitives
fixtures/                 Failure and model fixtures
tests/                    Unit, integration, recovery, and OS-capability tests
native/                   Windows native helper source
.github/workflows/        Build, test, coverage, and Sonar workflow
```

## Testing

Run local checks with:

```powershell
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
npm.cmd run test:coverage
```

Test classes include:

- Omega workflow and interruption/recovery tests;
- GitHub ingestion/watcher/ledger tests;
- localization and Sonar tests;
- repair handoff, scope, launch, diff, and proposal tests;
- Windows native and broker tests;
- a Tirion gateway integration test using a scripted local provider.

The Tirion integration test is opt-in but is enabled by default on Windows when Tirion is installed. Set `REDLINE_TIRION_INTEGRATION=0` to disable it. It proves only that the installed Tirion can use a scripted local gateway/provider path; it does not prove a live hosted-provider integration or an OS-confined worker.

Some Windows integration tests manipulate temporary ACLs and AppContainers. Run them only in an appropriate test environment. A future run should be monitored for temp-directory cleanup and ACL cleanup before interpreting the suite as a result.

Descendant-process probes inherit the worker's standard handles because hosted AppContainers may deny opening `NUL`. Junction probes require the authoritative files to remain unchanged whether Windows denies junction creation or the broker rejects a created junction; the host-planted junction test always exercises broker rejection.

## Recovery and run evidence

Omega persists checkpoint and execution state in each run directory:

```text
runs/<run-id>/
  checkpoint.json
  checkpoints.jsonl
  execution.log.jsonl
  morning-report.md
  morning-report.json
  repair/
    handoff.json
    authorization.json
    latest-attempt.json
    attempts/<attempt-id>/
      proposal.json
      proposal.patch
      proposal.md
      proposal.html
      worker/
```

Execution logs are timestamped and distinguish process start, stage start/completion/failure, investigator requests, recovery, and interruption events. A completed Omega stage is not rerun after a successful checkpoint. A stage interrupted in flight is rerun after restart.

A repair attempt can run in a disposable clone, but it should not be considered fully resumable from the parent process after every possible interruption. Existing worker evidence and diff validation determine whether an unfinished attempt can be presented safely.

## Recorded scope and honest status

Redline currently implements a complete local investigation-to-human-proposal MVP:

- real GitHub failure ingestion;
- Omega/Qwen investigation;
- deterministic localization;
- read-only Sonar intelligence;
- bounded plan verification;
- real Tirion repair in a disposable clone;
- captured diff and post-change tests;
- human approve/reject reporting.

The following are not part of the current MVP and must not be described as complete:

- post-repair Sonar analysis and quality-gate verification;
- automatic patch application;
- commit, push, pull-request creation, or merge;
- an OS-confined direct Tirion worker;
- a separately authenticated AppContainer broker in the production direct-repair command;
- a fully durable, parent-interruption resumable repair attempt ledger.

The experimental Windows broker, gateway, native ACL, AppContainer, Job Object, and recovery code remains in the repository for future hardening. It is not approved as the MVP worker boundary.

## Environment variables

Copy `.env.example` to `.env` for local development.

| Variable | Purpose |
|---|---|
| `GITHUB_TOKEN` | Read-only GitHub API access |
| `GITHUB_REPOSITORY` | Repository watched in GitHub mode |
| `SONAR_TOKEN` | Read-only SonarQube Cloud access |
| `SONAR_PROJECT_KEY` | SonarQube Cloud project key |
| `REDLINE_INVESTIGATOR_MODEL` | Omega investigator model |
| `OLLAMA_HOST` | Local or remote Ollama server root |
| `REDLINE_TIRION_PATH` | Optional Tirion executable path |
| `REDLINE_TIRION_INTEGRATION` | Set to `0` to disable the Windows Tirion integration test |

Credentials are read from the environment or Tirion settings and must never be committed or pasted into run artifacts.

## License

Redline is available under the [MIT License](LICENSE).
