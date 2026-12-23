# Redline Morning Report

Run `gh-dispatch-api-51175741608-a1-d7ef77` · generated 2026-12-22T22:38:32.617Z

> Source: **real GitHub API data** for `tashad19/dispatch-api` run 51175741608 (attempt 1), fetched read-only at 2026-12-22T22:32:09.566Z. Nothing was written to GitHub or SonarQube. No Tirion changes were made.

**A repair plan was verified and is ready for the coding worker; no code has been changed.**

| Failures investigated | Plans verified | Escalated |
|---|---|---|
| 1 | 1 | 0 |

## Incident

- Repository: tashad19/dispatch-api
- Commit: `5aeeb568c49b0ab0206f8f60b4951d27eaae6da5` on `fix/weekend-pickup-eta` · event: pull_request
- Pull request: [#6 fix(eta): count weekend and holiday handover day as pickup day](https://github.com/tashad19/dispatch-api/pull/6) by tashad19
- Workflow: [CI / verify](https://github.com/tashad19/dispatch-api/actions/runs/51175741608), attempt 1, step "Test"
- Changed files: 1 (from the pull request)

## Diagnosis

- Category: **test** · confidence: 95%
- Root cause: The test `estimateDelivery` fails because the expected date '2026-12-24' does not match the actual date '2026-12-23' when calculating delivery for a shipment handed over on a Saturday (2026-12-19). Similarly, the test fails for a holiday scenario where the expected date '2026-12-31' does not match the actual date '2026-12-30'. This indicates a bug in the date calculation logic for handling weekends and holidays.
- Recommended next action: `attempt_repair`: Fix the date calculation logic in `eta` function to correctly handle weekends and holidays, particularly for the test cases where the shipment is handed over on a Saturday or a holiday.
- Estimated repair risk: **medium** · human review requested by the investigator: **no**
- Investigated by: Failure Investigator (Omega agent, read-only) using `ollama:qwen3:4b`: 1 model call, 0 repairs, 5249 input + 484 generated tokens, 5733 tokens in total, 1 provider request, first byte after 155 s

Evidence from the job log (each line was checked against the supplied log):

```text
L222: AssertionError: expected '2026-12-23' to be '2026-12-24' // Object.is equality
L224: Expected: "2026-12-24"
L225: Received: "2026-12-23"
L238: AssertionError: expected '2026-12-30' to be '2026-12-31' // Object.is equality
L241: Received: "2026-12-30"
L272: Received: "2026-12-30"
```

## Failure localisation

- Test-to-source localization: **related changed files found**
- Method: static analysis of import statements read (read-only) from the repository at commit `5aeeb568c49b0ab0206f8f60b4951d27eaae6da5`; no model took part
- Failing test files named by the job log:
  - `tests/eta.test.ts` (L202, L221, L227; read)
- Changed source files related to a failing test:
  - `src/shipments/eta.ts`: **confirmed** (a failing test imports it directly)
    - from failing test `tests/eta.test.ts`:
      - `tests/eta.test.ts` line 2 imports `../src/shipments/eta.js` → `src/shipments/eta.ts`
- Files read: 3; limits: 1 package or alias import(s) were not followed

How localisation affected the repair decision:

- A failing test directly imports this changed file, so it is in scope: src/shipments/eta.ts.

## SonarQube

- SonarQube data: **available** for project `tashad19_dispatch-api` on https://sonarcloud.io, fetched 2026-12-22T22:38:32.588Z (read-only)
- Findings are from: **main-branch baseline only** (`main`), not an analysis of this change, analysed 2026-12-20T15:25:21+0000; commit `0abce773069db00b8f73e1b1a5167648181ca6e5` is **not** the failing commit `5aeeb568c49b0ab0206f8f60b4951d27eaae6da5`
- Why this analysis: SonarQube has no analysis of pull request #6; these are the main-branch baseline figures, which say nothing about this change
- Quality gate: **PASSED** (OK) for the main-branch baseline, not evidence about this change
- Metrics: bugs 1 · vulnerabilities 1 · code_smells 0 · security_hotspots 0 · coverage not reported · duplicated_lines_density 0.0 · new_bugs 0 · new_vulnerabilities 0 · new_code_smells 0 · new_security_hotspots 0 · new_coverage not reported · new_duplicated_lines_density not reported
- Open issues in files this change touches: 0

How SonarQube affected the repair decision:

- SonarQube did not change the decision. SonarQube: the findings are the main-branch baseline, not this change.

## Repair plan

- Action: **attempt_fix** · risk: **medium** · rule: `test-fix-with-reproduction`
- Attempt a medium-risk test fix limited to src/shipments/eta.ts.
- Expected files: `src/shipments/eta.ts`
- Why this is safe: A test failure in files this pull request changed; the failure must be reproduced before any repair.
- Required verification before any pull request:
  - Failure reproduced before the fix
  - Affected tests pass repeatedly
  - Full test suite passes
  - SonarQube quality gate compared with baseline
  - Run a new SonarQube analysis of the fix; the figures available now do not describe this change

## Plan verification (dry run)

- PASS `evidence-present`: 6 evidence lines cited
- PASS `evidence-matches-log`: every cited line and file appears verbatim in the job log
- PASS `plan-matches-investigation`: plan category, root cause and evidence agree with the investigation
- PASS `scope-within-pull-request`: 1 expected files, all changed by the pull request
- PASS `trust-boundary`: action attempt_fix is permitted for medium risk (test-fix-with-reproduction)
- PASS `sonar-consistency`: SonarQube: the findings are the main-branch baseline, not this change.
- PASS `scope-basis`: 1 expected files: 0 by log evidence, 1 by a verified import from a failing test

_Dry run: no code was modified and no tests were run. Re-analysis of a fix by SonarQube belongs to a later milestone; the SonarQube and repository data above was only read._

## Verified-plan handoff

- Artifact: `repair/handoff.json`
- Full plan digest: `421272b110c4c6281971db527b4fcc29b5f9a385e9cf769eabfd110ac904a1e6`
- Authorization eligibility: **eligible**
- This milestone records explicit authorization only; it does not launch Tirion.

## Run history

- Processes that worked on this run: 1 (0 resumed from a checkpoint)
- Stages re-executed after an interruption or failure: none
- Investigator model calls across all processes: 1 (a model call is a response, or a turn that failed)
- Investigation attempts: 1
- Model server requests: 1 sent, 0 failed, 0 sent again after a failure inside the provider
- Total time in model requests, failed ones included: 379 s
- Tokens in successful responses: 5249 input, 484 generated

## Needs your attention

- Review the handoff, then authorize it with `node src/cli.ts --authorize-repair 421272b110c4c6281971db527b4fcc29b5f9a385e9cf769eabfd110ac904a1e6 --run-id gh-dispatch-api-51175741608-a1-d7ef77`. This records approval only; no worker is launched.

No code was modified. No pull requests were created or merged.
