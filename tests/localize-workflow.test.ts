import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { runOrResume, type RunOptions } from "../src/engine/run.ts";
import { GitHubClient } from "../src/github/client.ts";
import { GitHubRepositoryReader } from "../src/localize/github-reader.ts";
import { RepositoryReadError } from "../src/localize/types.ts";
import { BASE, REPO, TEST_TOKEN, jobIdFor, runRoutes, stampedLog, startFakeGitHub, type FakeGitHub, type FakeRoutes } from "./fake-github.ts";
import { checkpointPhase, cleanupRun, logOf, newRunId, runPath, runsDir, sampleFixture, stageCounts } from "./helpers.ts";
import { diagnosis, forbiddenModel, settingsFor } from "./investigator-helpers.ts";
import { ETA_LOG, ETA_REPOSITORY, repositoryContentRoutes, shaFor } from "./localize-helpers.ts";

const RUN = 101;
const SHA = shaFor(RUN);
const servers: FakeGitHub[] = [];
const created: string[] = [];
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
  created.forEach(cleanupRun);
});

async function start(routes: FakeRoutes): Promise<FakeGitHub> {
  const server = await startFakeGitHub(routes);
  servers.push(server);
  return server;
}

const failLine = ETA_LOG.findIndex((line) => line.startsWith(" FAIL  tests/eta.test.ts > estimateDelivery > starts counting")) + 1;
const modelReply = (): string =>
  JSON.stringify(
    diagnosis({
      category: "test",
      rootCause: "The ETA for a Saturday handover is one day early.",
      evidence: [{ line: failLine, quote: "FAIL  tests/eta.test.ts > estimateDelivery > starts counting on Monday when handed over on a Saturday" }],
      suspectedFiles: ["tests/eta.test.ts"]
    })
  );

type Setup = { runId: string; github: FakeGitHub; options: (extra?: Partial<RunOptions>) => RunOptions };

/** A GitHub-mode run of the dispatch-api failure: the log, the PR's one changed file, and the repository's files, all served over HTTP. */
async function setup(label: string, overrides: FakeRoutes = {}, repository: Record<string, string> = ETA_REPOSITORY): Promise<Setup> {
  const runId = newRunId(label);
  created.push(runId);
  const routes: FakeRoutes = {
    ...runRoutes({ runId: RUN }),
    ...repositoryContentRoutes(repository, SHA),
    [`/blob/logs/${jobIdFor(RUN)}`]: { text: stampedLog(ETA_LOG) },
    [`${BASE}/pulls/7/files`]: { json: [{ filename: "src/shipments/eta.ts" }] },
    ...overrides
  };
  const github = await start(routes);
  const githubClient = new GitHubClient({ token: TEST_TOKEN, apiUrl: github.url, retryBaseDelayMs: 1, retryMaxDelayMs: 2, maxRetries: 1 });
  return {
    runId,
    github,
    options: (extra = {}) => ({
      runId,
      runsDir,
      github: { repository: REPO, runId: RUN, attempt: 1 },
      githubClient,
      investigator: settingsFor([modelReply()]).settings,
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
const repoRequests = (server: FakeGitHub) => server.requests.filter((request) => request.path.includes("/contents/") || request.path.includes("/git/trees/"));

describe("localization inside the workflow (dispatch-api ETA failure over HTTP)", () => {
  it("run 50827919265: a model that names the source file the log never prints no longer fails the investigation", async () => {
    const naming = JSON.stringify(
      diagnosis({
        category: "test",
        rootCause: "The ETA for a Saturday handover is one day early; the logic in src/shipments/eta.ts does not start counting on Monday.",
        evidence: [{ line: failLine, quote: "FAIL  tests/eta.test.ts > estimateDelivery > starts counting on Monday when handed over on a Saturday" }],
        suspectedFiles: ["src/shipments/eta.ts"]
      })
    );
    const { runId, options } = await setup("loc-hint", {});
    const result = await runOrResume(options({ investigator: settingsFor([naming]).settings }));
    assert.equal(result.status, "succeeded", result.error ?? "");
    assert.equal(result.report?.outcome, "fix_plan_verified");
    const text = report(runId);
    assert.match(text, /Files the model suggested that the log does not print \(unverified, not evidence, never used to scope a fix\): `src\/shipments\/eta\.ts`/);
    assert.match(text, /`src\/shipments\/eta\.ts`: \*\*confirmed\*\*/);
    assert.match(text, /PASS `scope-basis`: 1 expected files: 0 by log evidence, 1 by a verified import/);
    assert.equal(logOf(runId).filter((record) => record.event === "investigator.attempt_failed").length, 0);
  });

  it("the same unverified hint is not enough on its own: with the repository unreadable the plan still escalates", async () => {
    const naming = JSON.stringify(diagnosis({ category: "test", evidence: [{ line: failLine, quote: "FAIL  tests/eta.test.ts > estimateDelivery > starts counting" }], suspectedFiles: ["src/shipments/eta.ts"] }));
    const { runId, options } = await setup("loc-hint-down", { [`${BASE}/git/trees/${SHA}`]: { status: 503, json: { message: "down" } } });
    const result = await runOrResume(options({ investigator: settingsFor([naming]).settings }));
    assert.equal(result.status, "succeeded", result.error ?? "");
    assert.equal(result.report?.outcome, "escalated");
    assert.match(report(runId), /Expected files: none/);
  });

  it("localizes the failing test to the changed source file, plans a scoped fix and explains it", async () => {
    const { runId, github, options } = await setup("loc-eta");
    const result = await runOrResume(options());
    assert.equal(result.status, "succeeded", result.error ?? "");
    assert.equal(result.report?.outcome, "fix_plan_verified");
    assert.equal(result.report?.localization?.status, "localized");

    const text = report(runId);
    assert.match(text, /## Failure localisation/);
    assert.match(text, /`src\/shipments\/eta\.ts`: \*\*confirmed\*\*/);
    assert.match(text, /`tests\/eta\.test\.ts` line 2 imports `\.\.\/src\/shipments\/eta\.js`/);
    assert.match(text, /Expected files: `src\/shipments\/eta\.ts`/);
    assert.match(text, /PASS `scope-basis`: 1 expected files: 0 by log evidence, 1 by a verified import/);
    assert.doesNotMatch(text, /cannot-localise-failure/);

    // Read-only, and bounded to the failing test and what it imports: one file list, then three files at most.
    assert.ok(github.requests.every((request) => request.method === "GET"));
    assert.equal(github.hits(`${BASE}/git/trees/${SHA}`), 1);
    assert.deepEqual(
      repoRequests(github).filter((request) => request.path.includes("/contents/")).map((request) => request.path.replace(`${BASE}/contents/`, "")).sort(),
      ["src/shipments/eta.ts", "tests/eta.test.ts"]
    );
    assert.ok(github.requests.filter((request) => request.path.includes("/contents/")).every((request) => request.query.get("ref") === SHA));
    assert.ok(github.requests.every((request) => request.headers.authorization === `Bearer ${TEST_TOKEN}`));

    assert.ok(logOf(runId).some((record) => record.event === "localize.completed" && record.status === "localized" && record.confirmed === 1));
  });

  it("stores relationships, never source code, and keeps the token out of the run directory", async () => {
    const { runId, options } = await setup("loc-secret");
    await runOrResume(options());
    const files = everyRunFile(runId);
    assert.equal(files.includes(TEST_TOKEN), false);
    assert.equal(files.includes("export function estimateDelivery"), false, "file text is dropped after scanning");
    assert.equal(files.includes("describe(\"estimateDelivery\""), false);
    const saved = JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8")).checkpoint.state.nodes.localize_failure.content;
    assert.equal(saved.candidates[0].path, "src/shipments/eta.ts");
    assert.match(saved.candidates[0].links[0].chain[0].blobSha, /^[0-9a-f]{40}$/);
  });

  it("escalates, and says the analysis could not run, when the repository cannot be read", async () => {
    for (const [status, code] of [[503, "GITHUB_SERVER_ERROR"], [403, "GITHUB_FORBIDDEN"], [401, "GITHUB_UNAUTHORIZED"]] as const) {
      const { runId, options } = await setup(`loc-down-${status}`, { [`${BASE}/git/trees/${SHA}`]: { status, json: { message: "no" } } });
      const result = await runOrResume(options());
      assert.equal(result.status, "succeeded", "an unreadable repository must not fail the run");
      assert.equal(result.report?.outcome, "escalated");
      assert.equal(result.report?.localization?.status, "unavailable");
      const text = report(runId);
      assert.match(text, /\*\*unavailable\*\* \(the analysis could not run; this is not a finding\)/);
      assert.match(text, new RegExp(code));
      assert.match(text, /cannot-localise-failure/);
    }
  });

  it("keeps an indirect relationship as a candidate for the human, and escalates", async () => {
    const repository = { ...ETA_REPOSITORY, "tests/eta.test.ts": 'import { handler } from "../src/server.js";\nexport const x = handler;\n' };
    const { runId, options } = await setup("loc-indirect", {}, repository);
    const result = await runOrResume(options());
    assert.equal(result.report?.outcome, "escalated");
    const text = report(runId);
    assert.match(text, /\*\*not confirmed\*\* \(indirect import\); needs a human/);
    assert.match(text, /Expected files: none/);
    assert.match(text, /cannot-localise-failure/);
  });

  it("does not read a repository for a failure that names no failing test", async () => {
    const { runId, github, options } = await setup("loc-no-test", { [`/blob/logs/${jobIdFor(RUN)}`]: { text: stampedLog(["src/cart/total.ts(17,32): error TS2345: bad", "##[error]Process completed with exit code 2."]) } });
    const result = await runOrResume(options({ investigator: settingsFor([JSON.stringify(diagnosis({ evidence: [{ line: 1, quote: "error TS2345" }], suspectedFiles: ["src/cart/total.ts"] }))]).settings }));
    assert.equal(result.status, "succeeded", result.error ?? "");
    assert.equal(result.report?.localization?.status, "not_applicable");
    assert.equal(result.report?.localization?.reason, "no_failing_test_in_log");
    assert.equal(repoRequests(github).length, 0);
    assert.match(report(runId), /Test-to-source localization: \*\*not applicable\*\*: the job log names no failing test file/);
  });
});

describe("existing sources keep working", () => {
  it("a fixture run is unchanged: localization does not apply and nothing is read", async () => {
    const runId = newRunId("loc-fixture");
    created.push(runId);
    const result = await runOrResume({ runId, runsDir, fixturePath: sampleFixture, investigator: settingsFor([JSON.stringify(diagnosis())]).settings });
    assert.equal(result.status, "succeeded", result.error ?? "");
    assert.equal(result.report?.outcome, "fix_plan_verified");
    assert.deepEqual([result.report?.localization?.status, result.report?.localization?.reason], ["not_applicable", "sample_data"]);
    assert.match(report(runId), /Test-to-source localization: \*\*not applicable\*\*: the failure is sample data/);
    assert.equal(stageCounts(logOf(runId)).localize_failure?.completed, 1);
  });
});

describe("checkpoint recovery around the localization stage", () => {
  it("resumes after the stage fails, without asking the model again", async () => {
    const { runId, github, options } = await setup("loc-fail-during");
    const first = await runOrResume(options({ hooks: { failDuring: { stage: "localize_failure", remaining: 1 } } }));
    assert.notEqual(first.status, "succeeded");
    assert.equal(repoRequests(github).length, 0, "the injected failure came before any repository request");
    const saved = JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8")).checkpoint;
    assert.ok(saved.completedNodeIds.includes("investigate_failure"));
    assert.equal(saved.completedNodeIds.includes("localize_failure"), false);

    const guard = forbiddenModel();
    const resumed = await runOrResume(options({ investigator: guard.settings }));
    assert.equal(resumed.mode, "resumed");
    assert.equal(resumed.status, "succeeded", resumed.error ?? "");
    assert.equal(guard.model.calls, 0);
    assert.equal(resumed.report?.outcome, "fix_plan_verified");
    assert.equal(checkpointPhase(runId), "finished");
  });

  it("does not read the repository again once the localization is checkpointed", async () => {
    const { runId, github, options } = await setup("loc-after-ckpt");
    const first = await runOrResume(options({ hooks: { failDuring: { stage: "verify_plan", remaining: 1 } } }));
    assert.notEqual(first.status, "succeeded");
    const reads = repoRequests(github).length;
    assert.ok(reads >= 3);
    const saved = JSON.parse(readFileSync(runPath(runId, "checkpoint.json"), "utf8")).checkpoint;
    assert.equal(saved.state.nodes.localize_failure.content.status, "localized");

    const resumed = await runOrResume(options({ investigator: forbiddenModel().settings }));
    assert.equal(resumed.status, "succeeded", resumed.error ?? "");
    assert.equal(repoRequests(github).length, reads, "the same relationships are reused, not read again");
    assert.equal(stageCounts(logOf(runId)).localize_failure?.started, 1);
    assert.match(report(runId), /by a verified import/);
  });
});

describe("the GitHub repository reader", () => {
  const files = { "src/[id]/page.tsx": "export {};\n", "src/a b.ts": "export const a = 1;\n", "src/big.ts": "x" };
  async function reader(routes: FakeRoutes = {}): Promise<{ reader: GitHubRepositoryReader; github: FakeGitHub }> {
    const github = await start({ ...repositoryContentRoutes(files, SHA), ...routes });
    return { reader: new GitHubRepositoryReader(new GitHubClient({ token: TEST_TOKEN, apiUrl: github.url, retryBaseDelayMs: 1, retryMaxDelayMs: 2, maxRetries: 0 }), REPO), github };
  }

  it("lists files and reads inline base64 bodies with GET only, encoding each path segment", async () => {
    const { reader: repo, github } = await reader();
    assert.deepEqual((await repo.listFiles(SHA)).paths.sort(), Object.keys(files).sort());
    assert.equal((await repo.listFiles(SHA)).complete, true);
    const file = await repo.readFile("src/[id]/page.tsx", SHA);
    assert.equal(file?.text, "export {};\n");
    assert.match(file?.blobSha ?? "", /^[0-9a-f]{40}$/);
    assert.equal((await repo.readFile("src/a b.ts", SHA))?.text, "export const a = 1;\n");
    assert.ok(github.requests.every((request) => request.method === "GET"));
    assert.ok(github.requests.some((request) => request.path.endsWith("/src/%5Bid%5D/page.tsx") && request.query.get("ref") === SHA));
  });

  it("returns null for a missing file or a directory, and never fetches an unsafe path", async () => {
    const { reader: repo, github } = await reader({ [`${BASE}/contents/src`]: { json: [{ name: "a.ts" }] } });
    assert.equal(await repo.readFile("src/missing.ts", SHA), null);
    assert.equal(await repo.readFile("src", SHA), null);
    const before = github.requests.length;
    for (const path of ["../secret.ts", "/etc/passwd", "a\\b.ts", "a/../b.ts", "x?y=1", ""]) {
      await assert.rejects(repo.readFile(path, SHA), (error) => error instanceof RepositoryReadError && error.kind === "file" && error.code === "UNSAFE_PATH", path);
    }
    assert.equal(github.requests.length, before, "no request is made for an unsafe path");
  });

  it("refuses a file that is too large or not inline, as a problem with that one file", async () => {
    const { reader: repo } = await reader({
      [`${BASE}/contents/src/big.ts`]: { json: { type: "file", encoding: "base64", size: 900_000, content: "eA==", sha: "a".repeat(40) } },
      [`${BASE}/contents/src/a%20b.ts`]: { json: { type: "file", encoding: "none", size: 10, content: "", sha: "a".repeat(40) } }
    });
    await assert.rejects(repo.readFile("src/big.ts", SHA), (error) => error instanceof RepositoryReadError && error.kind === "file" && error.code === "FILE_TOO_LARGE");
    await assert.rejects(repo.readFile("src/a b.ts", SHA), (error) => error instanceof RepositoryReadError && error.kind === "file" && error.code === "FILE_NOT_INLINE");
  });

  it("reports a truncated listing, drops unsafe listed paths, and turns service errors into service failures", async () => {
    const tree = { sha: SHA, truncated: true, tree: [{ path: "src/ok.ts", type: "blob" }, { path: "../evil.ts", type: "blob" }, { path: "src", type: "tree" }, { path: "a\\b.ts", type: "blob" }] };
    const { reader: truncated } = await reader({ [`${BASE}/git/trees/${SHA}`]: { json: tree } });
    assert.deepEqual(await truncated.listFiles(SHA), { paths: ["src/ok.ts"], complete: false });

    for (const [status, code] of [[403, "GITHUB_FORBIDDEN"], [404, "GITHUB_NOT_FOUND"], [503, "GITHUB_SERVER_ERROR"]] as const) {
      const { reader: failing } = await reader({ [`${BASE}/git/trees/${SHA}`]: { status, json: { message: "no" } }, [`${BASE}/contents/src/ok.ts`]: { status, json: { message: "no" } } });
      await assert.rejects(failing.listFiles(SHA), (error) => error instanceof RepositoryReadError && error.kind === "service" && error.code === code, String(status));
      if (status !== 404) await assert.rejects(failing.readFile("src/ok.ts", SHA), (error) => error instanceof RepositoryReadError && error.kind === "service" && error.code === code);
    }
    const { reader: junk } = await reader({ [`${BASE}/git/trees/${SHA}`]: { json: { nope: true } } });
    await assert.rejects(junk.listFiles(SHA), (error) => error instanceof RepositoryReadError && error.code === "GITHUB_BAD_RESPONSE");
    await assert.rejects(junk.listFiles("not-a-sha"), (error) => error instanceof RepositoryReadError && error.code === "BAD_COMMIT");
  });
});
