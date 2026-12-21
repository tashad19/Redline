import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runOrResume, type RunOptions } from "../src/engine/run.ts";
import { GitHubClient } from "../src/github/client.ts";
import { SonarClient } from "../src/sonar/client.ts";
import { REPO, TEST_TOKEN, repositoryRoutes, startFakeGitHub, type FakeGitHub } from "./fake-github.ts";
import { SONAR_PROJECT, SONAR_TEST_TOKEN, failingCondition, gateReply, issueEntry, issuesReply, sonarRoutes, type SonarRouteSpec } from "./fake-sonar.ts";
import { checkpointPhase, cleanupRun, logOf, newRunId, runPath, runsDir, sampleFixture, stageCounts } from "./helpers.ts";
import { forbiddenModel, reply, settingsFor } from "./investigator-helpers.ts";

const RUN = 101;
const servers: FakeGitHub[] = [];
const created: string[] = [];
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
  created.forEach(cleanupRun);
});

async function start(routes: Parameters<typeof startFakeGitHub>[0]): Promise<FakeGitHub> {
  const server = await startFakeGitHub(routes);
  servers.push(server);
  return server;
}

type Setup = { runId: string; github: FakeGitHub; sonar: FakeGitHub; options: (extra?: Partial<RunOptions>) => RunOptions };

/** A GitHub-mode run: the failure comes from a fake GitHub, and SonarQube is a fake Sonar API (or absent). */
async function setup(label: string, spec: SonarRouteSpec | null): Promise<Setup> {
  const runId = newRunId(label);
  created.push(runId);
  const github = await start(repositoryRoutes([{ runId: RUN }]));
  const sonar = await start(sonarRoutes(spec ?? {}));
  const githubClient = new GitHubClient({ token: TEST_TOKEN, apiUrl: github.url, retryBaseDelayMs: 1, retryMaxDelayMs: 2 });
  const sonarContext = { projectKey: SONAR_PROJECT, client: new SonarClient({ token: SONAR_TEST_TOKEN, host: sonar.url, retryBaseDelayMs: 1, retryMaxDelayMs: 2, maxRetries: 1 }) };
  return {
    runId,
    github,
    sonar,
    options: (extra = {}) => ({
      runId,
      runsDir,
      github: { repository: REPO, runId: RUN, attempt: 1 },
      githubClient,
      ...(spec === null ? {} : { sonar: sonarContext }),
      investigator: settingsFor([reply()]).settings,
      ...extra
    })
  };
}

const report = (runId: string): string => readFileSync(runPath(runId, "morning-report.md"), "utf8");
const everyRunFile = (runId: string): string => {
  const collect = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory() ? collect(path) : [readFileSync(path, "utf8")];
    });
  return collect(runPath(runId)).join("\n");
};

describe("the Sonar stage in a GitHub-mode run", () => {
  it("puts the pull request's SonarQube findings in the report and accounts for a failing gate", async () => {
    const { runId, sonar, options } = await setup("sonar-ok", { gate: gateReply("ERROR", [failingCondition]), issues: issuesReply([issueEntry("i1", { severity: "MAJOR", message: "Remove this unused variable." })]) });
    const result = await runOrResume(options());
    assert.equal(result.status, "succeeded", result.error ?? "");
    assert.equal(result.report?.outcome, "fix_plan_verified");
    assert.equal(result.report?.sonar?.status, "available");

    const text = report(runId);
    assert.match(text, /## SonarQube/);
    assert.match(text, /pull request analysis\*\* \(#7/);
    assert.match(text, /commit `a+101` is the failing commit/);
    assert.match(text, /Quality gate: \*\*FAILED\*\* \(ERROR\)/);
    assert.match(text, /new_coverage.*actual 42.5/);
    assert.match(text, /\[MAJOR CODE_SMELL\] \(changed file\) src\/cart\/total\.ts:17 - Remove this unused variable\./);
    assert.match(text, /How SonarQube affected the repair decision/);
    assert.match(text, /SonarQube did not change the decision\. SonarQube: the quality gate of this analysis is failing; 1 open issue in files the fix would change\./);
    assert.ok(result.report?.sonar && result.report.sonar.status === "available");
    assert.ok(sonar.requests.every((request) => request.method === "GET"));

    const records = logOf(runId);
    assert.ok(records.some((record) => record.event === "sonar.request" && record.target === "/api/qualitygates/project_status" && record.status === 200));
    assert.ok(records.some((record) => record.event === "sonar.completed" && record.status === "available" && record.scope === "pull_request" && record.gate === "ERROR"));
  });

  it("escalates a vulnerability found in a file the fix would change", async () => {
    const { runId, options } = await setup("sonar-vuln", { issues: issuesReply([issueEntry("v1", { type: "VULNERABILITY", severity: "BLOCKER", message: "Make sure this is safe." })]) });
    const result = await runOrResume(options());
    assert.equal(result.report?.outcome, "escalated");
    assert.match(report(runId), /sonar-vulnerability-in-scope/);
    assert.match(report(runId), /turned an attempted repair into an escalation/);
  });

  it("escalates, and says UNAVAILABLE rather than PASSED, when SonarQube is down", async () => {
    const { runId, sonar, options } = await setup("sonar-down", {});
    sonar.routes["/api/project_pull_requests/list"] = { status: 503 };
    const result = await runOrResume(options());
    assert.equal(result.status, "succeeded", "a Sonar outage must not fail the run: the report says what is missing");
    assert.equal(result.report?.outcome, "escalated");
    const text = report(runId);
    assert.match(text, /SonarQube data: \*\*unavailable\*\*/);
    assert.match(text, /SONAR_SERVER_ERROR/);
    assert.doesNotMatch(text, /PASSED/);
    assert.equal(result.report?.sonar?.status, "unavailable");
  });

  it("keeps working, and says so, when SonarQube is not configured", async () => {
    const { runId, sonar, options } = await setup("sonar-off", null);
    const result = await runOrResume(options());
    assert.equal(result.report?.outcome, "fix_plan_verified");
    assert.equal(sonar.requests.length, 0);
    assert.match(report(runId), /SonarQube: \*\*not configured\*\*/);
    assert.match(report(runId), /Quality gate: \*\*not assessed\*\*/);
  });

  it("does not look sample data up in a real SonarQube project", async () => {
    const runId = newRunId("sonar-fixture");
    created.push(runId);
    const sonar = await start(sonarRoutes());
    const result = await runOrResume({
      runId,
      runsDir,
      fixturePath: sampleFixture,
      investigator: settingsFor([reply()]).settings,
      sonar: { projectKey: SONAR_PROJECT, client: new SonarClient({ token: SONAR_TEST_TOKEN, host: sonar.url }) }
    });
    assert.equal(result.report?.outcome, "fix_plan_verified");
    assert.equal(sonar.requests.length, 0);
    assert.match(report(runId), /SonarQube: \*\*not queried\*\*/);
  });

  it("keeps both tokens out of the run directory, even when a server echoes one back", async () => {
    const { runId, options } = await setup("sonar-secret", { gate: { status: 403, json: { errors: [{ msg: `denied for ${SONAR_TEST_TOKEN}` }] } } });
    const result = await runOrResume(options());
    assert.equal(result.status, "succeeded");
    assert.match(report(runId), /FORBIDDEN|SONAR_FORBIDDEN/);
    const files = everyRunFile(runId);
    assert.equal(files.includes(SONAR_TEST_TOKEN), false);
    assert.equal(files.includes(TEST_TOKEN), false);
  });
});

describe("checkpoint recovery around the Sonar stage", () => {
  it("resumes after the Sonar stage fails, without asking the model again, and then reads SonarQube", async () => {
    const { runId, sonar, options } = await setup("sonar-fail-during", {});
    const first = await runOrResume(options({ hooks: { failDuring: { stage: "gather_sonar_intelligence", remaining: 1 } } }));
    assert.notEqual(first.status, "succeeded");
    assert.equal(sonar.requests.length, 0, "the injected failure came before any SonarQube request");
    const saved = JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8")).checkpoint;
    assert.ok(saved.completedNodeIds.includes("investigate_failure"));
    assert.equal(saved.completedNodeIds.includes("gather_sonar_intelligence"), false);

    const guard = forbiddenModel();
    const resumed = await runOrResume(options({ investigator: guard.settings }));
    assert.equal(resumed.mode, "resumed");
    assert.equal(resumed.status, "succeeded", resumed.error ?? "");
    assert.equal(guard.model.calls, 0, "the checkpointed diagnosis is reused");
    assert.ok(sonar.requests.length >= 3);
    const counts = stageCounts(logOf(runId));
    assert.equal(counts.investigate_failure?.started, 1);
    assert.equal(counts.gather_sonar_intelligence?.completed, 1);
    assert.equal(checkpointPhase(runId), "finished");
  });

  it("does not ask SonarQube again once its findings are checkpointed", async () => {
    const { runId, sonar, options } = await setup("sonar-after-ckpt", {});
    const first = await runOrResume(options({ hooks: { failDuring: { stage: "verify_plan", remaining: 1 } } }));
    assert.notEqual(first.status, "succeeded");
    const asked = sonar.requests.length;
    assert.ok(asked >= 3);
    const saved = JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8")).checkpoint;
    assert.equal(saved.state.nodes.gather_sonar_intelligence.content.status, "available");

    const resumed = await runOrResume(options({ investigator: forbiddenModel().settings }));
    assert.equal(resumed.status, "succeeded", resumed.error ?? "");
    assert.equal(sonar.requests.length, asked, "the same findings are reused, not fetched again");
    assert.match(report(runId), /How SonarQube affected the repair decision/);
    assert.ok(existsSync(runPath(runId, "morning-report.json")));
  });
});
