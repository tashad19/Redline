import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { after, describe, it } from "node:test";
import { CheckpointError, ConfigurationError } from "../src/engine/errors.ts";
import { runDirectory } from "../src/engine/run.ts";
import { GitHubApiError, GitHubClient, type GitHubClientOptions } from "../src/github/client.ts";
import { getRun, listFailedRuns } from "../src/github/discover.ts";
import { DEFAULT_MAX_FAILURES, GitHubLedger, ledgerPath, redlineRunIdFor, stateDirectory } from "../src/github/ledger.ts";
import { acquireLock } from "../src/github/lock.ts";
import { GitHubWatcher, type WatcherOptions } from "../src/github/watcher.ts";
import { BASE, REPO, SIGNED_SECRET, TEST_TOKEN, listingEntry, repositoryRoutes, runRoutes, startFakeGitHub, type FakeGitHub, type FakeRoutes } from "./fake-github.ts";
import { reply, settingsFor } from "./investigator-helpers.ts";

const servers: FakeGitHub[] = [];
const watchers: GitHubWatcher[] = [];
const dirs: string[] = [];
after(async () => {
  watchers.forEach((watcher) => watcher.close());
  await Promise.all(servers.map((server) => server.close()));
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const tempDir = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `redline-${label}-`));
  dirs.push(dir);
  return dir;
};
async function fakeWith(routes: FakeRoutes): Promise<FakeGitHub> {
  const server = await startFakeGitHub(routes);
  servers.push(server);
  return server;
}
const clientFor = (fake: FakeGitHub, extra: Partial<GitHubClientOptions> = {}): GitHubClient =>
  new GitHubClient({ token: TEST_TOKEN, apiUrl: fake.url, retryBaseDelayMs: 1, retryMaxDelayMs: 2, maxRetries: 1, ...extra });

const LISTING = `${BASE}/actions/runs`;

describe("discovery of failed runs", () => {
  it("asks only for failures inside the lookback window, oldest first, counting entries it cannot use", async () => {
    const since = new Date("2026-12-18T12:00:00.123Z");
    const fake = await fakeWith({
      [LISTING]: {
        json: {
          workflow_runs: [
            { ...listingEntry({ runId: 30 }), created_at: "2026-12-19T09:00:00Z" },
            { ...listingEntry({ runId: 10 }), created_at: "2026-12-19T07:00:00Z" },
            { ...listingEntry({ runId: 20, attempt: 2 }), created_at: "2026-12-19T08:00:00Z" },
            { id: "x", run_attempt: 1, created_at: "2026-12-19T08:00:00Z" },
            { ...listingEntry({ runId: 40 }), run_attempt: undefined },
            "garbage"
          ]
        }
      }
    });
    const listing = await listFailedRuns(clientFor(fake), REPO, { since });
    assert.deepEqual(listing.runs.map((run) => [run.runId, run.attempt]), [[10, 1], [20, 2], [30, 1]]);
    assert.equal(listing.malformed, 3);
    assert.equal(listing.truncated, false);
    const query = fake.requests[0]?.query;
    assert.equal(query?.get("status"), "failure");
    assert.equal(query?.get("created"), ">=2026-12-18T12:00:00Z");
    assert.equal(query?.get("per_page"), "100");
  });

  it("reads further pages and reports when it stopped before the last one", async () => {
    let origin = "";
    const fake = await fakeWith({
      [LISTING]: (request) =>
        request.query.get("page") === "2"
          ? { json: { workflow_runs: [listingEntry({ runId: 2 })] } }
          : { json: { workflow_runs: [listingEntry({ runId: 1 })] }, headers: { link: `<${origin}${LISTING}?page=2>; rel="next"` } }
    });
    origin = fake.url;
    assert.deepEqual((await listFailedRuns(clientFor(fake), REPO, { since: new Date() })).runs.map((run) => run.runId), [1, 2]);
    const limited = await listFailedRuns(clientFor(fake), REPO, { since: new Date(), maxPages: 1 });
    assert.equal(limited.truncated, true);
  });

  it("rejects a listing that is not a list of runs, and describes one run's newest attempt", async () => {
    const fake = await fakeWith({ [LISTING]: { json: { nothing: true } }, [`${BASE}/actions/runs/9`]: { json: { ...listingEntry({ runId: 9, attempt: 3 }), status: "in_progress", conclusion: null } } });
    await assert.rejects(listFailedRuns(clientFor(fake), REPO, { since: new Date() }), (error: unknown) => error instanceof GitHubApiError && error.code === "GITHUB_BAD_RESPONSE");
    const run = await getRun(clientFor(fake), REPO, 9);
    assert.deepEqual([run.candidate.attempt, run.status, run.conclusion], [3, "in_progress", null]);
    await assert.rejects(getRun(clientFor(fake), REPO, 10), (error: unknown) => error instanceof GitHubApiError && error.code === "GITHUB_NOT_FOUND");
  });
});

describe("ledger", () => {
  it("records each run attempt durably and survives a restart", () => {
    const dir = tempDir("ledger");
    const path = ledgerPath(dir, REPO);
    const ledger = GitHubLedger.open(path, REPO);
    assert.equal(ledger.needsWork(1, 1), true);
    ledger.begin(1, 1);
    assert.equal(ledger.needsWork(1, 1), true, "an interrupted (processing) run must be picked up again");
    ledger.complete(1, 1, "fix_plan_verified");
    ledger.begin(2, 1);
    ledger.skip(2, 1, "GITHUB_LOGS_UNAVAILABLE: expired");

    const reopened = GitHubLedger.open(path, REPO);
    assert.equal(reopened.needsWork(1, 1), false);
    assert.equal(reopened.needsWork(2, 1), false);
    assert.equal(reopened.needsWork(1, 2), true, "a retried run is a new attempt, and a new failure");
    assert.equal(reopened.get(1, 1)?.outcome, "fix_plan_verified");
    assert.deepEqual(readdirSync(stateDirectory(dir)).filter((name) => name.endsWith(".tmp")), [], "no half-written temp file is left behind");
  });

  it("retries a failed run only until it has failed the allowed number of times", () => {
    const ledger = GitHubLedger.open(ledgerPath(tempDir("ledger"), REPO), REPO);
    ledger.begin(5, 1);
    for (let failure = 1; failure < DEFAULT_MAX_FAILURES; failure += 1) {
      ledger.fail(5, 1, "boom");
      assert.equal(ledger.needsWork(5, 1), true);
      ledger.begin(5, 1);
    }
    assert.equal(ledger.get(5, 1)?.failures, DEFAULT_MAX_FAILURES - 1);
    ledger.fail(5, 1, "boom");
    assert.equal(ledger.needsWork(5, 1), false);
    assert.equal(ledger.needsWork(5, 1, DEFAULT_MAX_FAILURES + 1), true);
  });

  it("derives a stable, valid run id from the repository, run and attempt", () => {
    const id = redlineRunIdFor("Acme/Widgets", 123456789, 2);
    assert.equal(id, redlineRunIdFor("Acme/Widgets", 123456789, 2), "same inputs, same id");
    assert.match(id, /^gh-Widgets-123456789-a2-[0-9a-f]{6}$/);
    assert.equal(id.slice(-6), redlineRunIdFor("acme/widgets", 123456789, 2).slice(-6), "repository names are case-insensitive");
    assert.notEqual(id, redlineRunIdFor(REPO, 123456789, 3));
    assert.notEqual(redlineRunIdFor("a/widgets", 1, 1), redlineRunIdFor("b/widgets", 1, 1));
    assert.match(redlineRunIdFor("a/--Widget--", 1, 1), /^gh-Widget-1-a1-/);
    assert.match(redlineRunIdFor("a/---", 1, 1), /^gh-repo-1-a1-/);
    assert.match(redlineRunIdFor(`a/a${"-".repeat(20_000)}b`, 1, 1), /^gh-a/);
    const odd = redlineRunIdFor(`o/${"very.long_repo-name".repeat(10)}`, 99999999999, 12);
    assert.ok(odd.length <= 64);
    runDirectory(tempDir("id"), id);
    runDirectory(tempDir("id"), odd); // must be a legal run directory name
  });

  it("refuses a ledger it cannot trust, rather than guessing which runs were already investigated", () => {
    const dir = tempDir("ledger");
    const path = ledgerPath(dir, REPO);
    mkdirSync(stateDirectory(dir), { recursive: true });
    const open = (content: string, repository = REPO): unknown => {
      writeFileSync(path, content);
      return () => GitHubLedger.open(path, repository);
    };
    assert.throws(open("{ not json") as () => void, CheckpointError);
    assert.throws(open(JSON.stringify({ version: 2, repository: REPO, entries: {} })) as () => void, CheckpointError);
    assert.throws(open(JSON.stringify({ version: 1, repository: "other/repo", entries: {} })) as () => void, CheckpointError);
    assert.throws(open(JSON.stringify({ version: 1, repository: REPO, entries: { "1#1": { runId: 2, attempt: 1, status: "completed", redlineRunId: "x" } } })) as () => void, CheckpointError);
    assert.throws(open(JSON.stringify({ version: 1, repository: REPO, entries: { "1#1": { runId: 1, attempt: 1, status: "maybe", redlineRunId: "x" } } })) as () => void, CheckpointError);
  });
});

describe("single-watcher lock", () => {
  it("lets one watcher in, refuses a second, and lets the next one in after release", () => {
    const path = join(tempDir("lock"), "x.lock");
    const release = acquireLock(path);
    assert.equal(readFileSync(path, "utf8"), String(process.pid));
    assert.throws(() => acquireLock(path), /already working on this repository/);
    release();
    assert.equal(existsSync(path), false);
    acquireLock(path)();
  });

  it("takes over a lock left by a killed process, which is what crash recovery needs", () => {
    const path = join(tempDir("lock"), "x.lock");
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    assert.ok(typeof dead === "number");
    writeFileSync(path, String(dead));
    const release = acquireLock(path);
    assert.equal(readFileSync(path, "utf8"), String(process.pid));
    release();
    writeFileSync(path, "not a pid");
    acquireLock(path)();
  });

  it("refuses to take a lock held by a live process", () => {
    const path = join(tempDir("lock"), "x.lock");
    writeFileSync(path, String(process.ppid));
    assert.throws(() => acquireLock(path), /already working on this repository/);
  });
});

describe("watcher: polling, deduplication and recovery", () => {
  function open(fake: FakeGitHub, turns: Parameters<typeof settingsFor>[0], extra: Partial<WatcherOptions> = {}, runsDir = tempDir("watch")) {
    const model = settingsFor(turns);
    const progress: string[] = [];
    const watcher = GitHubWatcher.open({
      repository: REPO,
      runsDir,
      client: clientFor(fake),
      investigator: model.settings,
      onProgress: (message) => progress.push(message),
      ...extra
    });
    watchers.push(watcher);
    return { watcher, model, progress, runsDir };
  }
  const detailHits = (fake: FakeGitHub, runId: number, attempt = 1): number => fake.hits(`${BASE}/actions/runs/${runId}/attempts/${attempt}/jobs`);

  it("investigates a new failed run end to end, and never again on later polls", async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const { watcher, model, runsDir } = open(fake, [reply()]);

    const first = await watcher.pollOnce();
    assert.deepEqual([first.listed, first.alreadyHandled, first.processed.length], [1, 0, 1]);
    const [run] = first.processed;
    assert.equal(run?.result, "completed");
    assert.equal(run?.detail, "fix_plan_verified");
    assert.match(readFileSync(run?.reportPath ?? "", "utf8"), /real GitHub API data/);
    assert.equal(watcher.ledger.get(1001, 1)?.status, "completed");
    assert.equal(model.model.calls, 1);

    const second = await watcher.pollOnce();
    assert.deepEqual([second.alreadyHandled, second.processed.length], [1, 0]);
    assert.equal(model.model.calls, 1, "the model is not asked about the same failure twice");
    assert.equal(detailHits(fake, 1001), 1, "and GitHub is not asked for its details twice");
    assert.ok(existsSync(join(runsDir, run?.redlineRunId ?? "", "morning-report.md")));
  });

  it("survives a restart: a new watcher on the same state does nothing for what is already done", async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const runsDir = tempDir("watch");
    const one = open(fake, [reply()], {}, runsDir);
    await one.watcher.pollOnce();
    one.watcher.close();

    const two = open(fake, [new Error("must not be called")], {}, runsDir);
    const summary = await two.watcher.pollOnce();
    assert.deepEqual([summary.alreadyHandled, summary.processed.length], [1, 0]);
    assert.equal(two.model.model.calls, 0);
  });

  it("treats a re-run that fails again as a new attempt, with its own Redline run", async () => {
    const fake = await fakeWith({ ...repositoryRoutes([{ runId: 1001 }]), ...runRoutes({ runId: 1001, attempt: 2 }) });
    const { watcher, model } = open(fake, [reply(), reply()]);
    const first = await watcher.pollOnce();
    fake.routes[LISTING] = { json: { workflow_runs: [listingEntry({ runId: 1001, attempt: 2 })] } };
    const second = await watcher.pollOnce();

    assert.equal(second.processed.length, 1);
    assert.equal(second.processed[0]?.attempt, 2);
    assert.notEqual(second.processed[0]?.redlineRunId, first.processed[0]?.redlineRunId);
    assert.equal(model.model.calls, 2);
    assert.equal(watcher.ledger.get(1001, 1)?.status, "completed");
    assert.equal(watcher.ledger.get(1001, 2)?.status, "completed");
    assert.equal(detailHits(fake, 1001, 1), 1);
  });

  it("counts a run that appears on two overlapping pages once", async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    fake.routes[LISTING] = { json: { workflow_runs: [listingEntry({ runId: 1001 }), listingEntry({ runId: 1001 })] } };
    const { watcher, model } = open(fake, [reply(), reply()]);
    const summary = await watcher.pollOnce();
    assert.deepEqual([summary.listed, summary.processed.length], [1, 1]);
    assert.equal(model.model.calls, 1);
  });

  it("investigates at most the configured number of new failures per poll, oldest first, and leaves the rest for the next poll", async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 3 }, { runId: 1 }, { runId: 2 }]));
    fake.routes[LISTING] = {
      json: { workflow_runs: [3, 1, 2].map((runId) => ({ ...listingEntry({ runId }), created_at: `2026-12-19T0${runId}:00:00Z` })) }
    };
    const { watcher } = open(fake, [reply(), reply(), reply()], { maxRunsPerPoll: 2 });
    const first = await watcher.pollOnce();
    assert.deepEqual(first.processed.map((run) => run.runId), [1, 2]);
    assert.equal(first.deferred, 1);
    const second = await watcher.pollOnce();
    assert.deepEqual(second.processed.map((run) => run.runId), [3]);
    assert.equal(second.deferred, 0);
  });

  it("skips for good a run whose logs have expired, without asking GitHub about it again", async () => {
    const routes = repositoryRoutes([{ runId: 1001 }]);
    routes[`${BASE}/actions/jobs/5001/logs`] = { status: 404, json: { message: "Not Found" } };
    const fake = await fakeWith(routes);
    const { watcher, model } = open(fake, [reply()]);
    const first = await watcher.pollOnce();
    assert.equal(first.processed[0]?.result, "skipped");
    assert.match(first.processed[0]?.detail ?? "", /GITHUB_LOGS_UNAVAILABLE/);
    assert.equal(watcher.ledger.get(1001, 1)?.status, "skipped");
    await watcher.pollOnce();
    assert.equal(detailHits(fake, 1001), 1);
    assert.equal(model.model.calls, 0, "no log means no evidence and no model call");
  });

  it("does not skip a run for a permission problem: it fails, so fixing the token lets it proceed", async () => {
    const routes = repositoryRoutes([{ runId: 1001 }]);
    const jobs = routes[`${BASE}/actions/runs/1001/attempts/1/jobs`] as object;
    routes[`${BASE}/actions/runs/1001/attempts/1/jobs`] = { status: 403, json: { message: "Resource not accessible by personal access token" } };
    const fake = await fakeWith(routes);
    const { watcher } = open(fake, [reply()]);
    const failed = await watcher.pollOnce();
    assert.equal(failed.processed[0]?.result, "failed");
    assert.match(failed.processed[0]?.detail ?? "", /GITHUB_FORBIDDEN/);
    assert.equal(watcher.ledger.get(1001, 1)?.status, "failed");

    fake.routes[`${BASE}/actions/runs/1001/attempts/1/jobs`] = jobs as never;
    const fixed = await watcher.pollOnce();
    assert.equal(fixed.processed[0]?.result, "completed");
  });

  it("resumes a failed investigation on the next poll without fetching from GitHub again", { timeout: 60_000 }, async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const boom = () => new Error("503 model unavailable");
    const { watcher, model } = open(fake, [boom(), boom(), boom(), reply()]);

    const first = await watcher.pollOnce();
    assert.equal(first.processed[0]?.result, "failed");
    assert.equal(watcher.ledger.get(1001, 1)?.failures, 1);
    assert.equal(detailHits(fake, 1001), 1);

    const second = await watcher.pollOnce();
    assert.equal(second.processed[0]?.result, "completed");
    assert.equal(model.model.calls, 4);
    assert.equal(detailHits(fake, 1001), 1, "the failure was checkpointed by load_failure, so the resume did not refetch it");
    assert.match(readFileSync(second.processed[0]?.reportPath ?? "", "utf8"), /re-executed after an interruption or failure: investigate_failure/);
  });

  it("stops retrying a run after the allowed number of failures", { timeout: 60_000 }, async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const { watcher } = open(fake, Array.from({ length: 3 }, () => new Error("503")), { maxFailures: 1 });
    assert.equal((await watcher.pollOnce()).processed[0]?.result, "failed");
    const next = await watcher.pollOnce();
    assert.deepEqual([next.processed.length, next.alreadyHandled], [0, 1]);
  });

  it("resumes an interrupted run that the listing no longer shows, before looking at new failures", async () => {
    const fake = await fakeWith({ ...repositoryRoutes([{ runId: 1001 }]), ...runRoutes({ runId: 555 }) });
    const { watcher } = open(fake, [reply(), reply()]);
    watcher.ledger.begin(555, 1); // what a process killed mid-run leaves behind
    const summary = await watcher.pollOnce();
    assert.equal(summary.resumed, 1);
    assert.deepEqual(summary.processed.map((run) => run.runId), [555, 1001]);
    assert.ok(summary.processed.every((run) => run.result === "completed"));
  });

  it("is idempotent even if the ledger was lost: the finished Redline run is found and not repeated", async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const runsDir = tempDir("watch");
    const one = open(fake, [reply()], {}, runsDir);
    await one.watcher.pollOnce();
    one.watcher.close();
    rmSync(ledgerPath(runsDir, REPO));

    const two = open(fake, [new Error("must not be called")], {}, runsDir);
    const summary = await two.watcher.pollOnce();
    assert.equal(summary.processed[0]?.result, "completed");
    assert.equal(two.model.model.calls, 0);
    assert.equal(two.watcher.ledger.get(1001, 1)?.status, "completed");
  });

  it("investigates one named run, but not one that is still running or did not fail", async () => {
    const fake = await fakeWith({ ...repositoryRoutes([]), ...runRoutes({ runId: 1001 }), [`${BASE}/actions/runs/1001`]: { json: listingEntry({ runId: 1001 }) } });
    fake.routes[`${BASE}/actions/runs/77`] = { json: { ...listingEntry({ runId: 77 }), status: "in_progress", conclusion: null } };
    fake.routes[`${BASE}/actions/runs/78`] = { json: { ...listingEntry({ runId: 78 }), conclusion: "success" } };
    const { watcher } = open(fake, [reply()]);

    for (const runId of [77, 78]) {
      const none = await watcher.pollRun(runId);
      assert.equal(none.processed.length, 0);
      assert.match(none.notes[0] ?? "", /not a finished failure/);
      assert.equal(watcher.ledger.get(runId, 1), undefined, "nothing is recorded for a run that is not yet a failure");
    }
    const done = await watcher.pollRun(1001);
    assert.equal(done.processed[0]?.result, "completed");
  });

  it("allows only one watcher per repository at a time", async () => {
    const fake = await fakeWith(repositoryRoutes([]));
    const runsDir = tempDir("watch");
    const { watcher } = open(fake, [reply()], {}, runsDir);
    assert.throws(() => open(fake, [reply()], {}, runsDir), ConfigurationError);
    watcher.close();
    open(fake, [reply()], {}, runsDir);
  });

  it("refuses to run on a corrupt ledger and releases its lock", async () => {
    const fake = await fakeWith(repositoryRoutes([]));
    const runsDir = tempDir("watch");
    mkdirSync(stateDirectory(runsDir), { recursive: true });
    writeFileSync(ledgerPath(runsDir, REPO), "{ broken");
    assert.throws(() => open(fake, [reply()], {}, runsDir), CheckpointError);
    writeFileSync(ledgerPath(runsDir, REPO), JSON.stringify({ version: 1, repository: REPO, entries: {} }));
    open(fake, [reply()], {}, runsDir);
  });

  it("writes timestamped watcher events, and no secret reaches any file it creates", async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const { watcher, runsDir, progress } = open(fake, [reply()]);
    await watcher.pollOnce();

    const events = watcher.log.read();
    assert.deepEqual(events.map((record) => record.event).filter((event) => event.startsWith("poll.") || event.startsWith("run.")), ["poll.started", "poll.listed", "run.started", "run.completed", "poll.completed"]);
    assert.ok(events.every((record) => typeof record.ts === "string" && !Number.isNaN(Date.parse(record.ts))));
    assert.ok(events.some((record) => record.event === "github.request"));
    assert.ok(progress.every((line) => /^\d{4}-\d\d-\d\dT/.test(line)), "terminal lines are timestamped");

    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else files.push(path);
      }
    };
    walk(runsDir);
    for (const expected of [".ledger.json", ".watch.log.jsonl", "checkpoint.json", "execution.log.jsonl", "morning-report.md"]) {
      assert.ok(files.some((file) => file.endsWith(expected)), `${expected} was written, and so was scanned`);
    }
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      assert.ok(!content.includes(TEST_TOKEN), `${file} contains the token`);
      assert.ok(!content.includes(SIGNED_SECRET), `${file} contains a signed URL`);
    }
    assert.ok(!progress.join("\n").includes(TEST_TOKEN));
  });
});

describe("watcher: the polling loop", () => {
  function loop(fake: FakeGitHub, extra: Partial<WatcherOptions> = {}) {
    const controller = new AbortController();
    const sleeps: number[] = [];
    const watcher = GitHubWatcher.open({
      repository: REPO,
      runsDir: tempDir("loop"),
      client: clientFor(fake, { maxRetries: 0 }),
      investigator: settingsFor([reply(), reply()]).settings,
      signal: controller.signal,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length >= 2) controller.abort();
      },
      ...extra
    });
    watchers.push(watcher);
    return { watcher, sleeps, controller };
  }

  it("polls, sleeps for the interval, and stops when told to", async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const { watcher, sleeps } = loop(fake);
    await watcher.watch(30_000);
    assert.deepEqual(sleeps, [30_000, 30_000]);
    assert.equal(fake.hits(LISTING), 2, "one poll per cycle");
    assert.equal(fake.hits(`${BASE}/actions/runs/1001/attempts/1/jobs`), 1, "the failure was investigated once across both polls");
    const events = watcher.log.read().map((record) => record.event);
    assert.equal(events[0], "watch.started");
    assert.equal(events.at(-1), "watch.stopped");
  });

  it("rides out an outage of GitHub: logs it, waits, and polls again", async () => {
    const fake = await fakeWith({ [LISTING]: [{ status: 503, json: { message: "down" } }, { json: { workflow_runs: [] } }] });
    const { watcher, sleeps } = loop(fake);
    await watcher.watch(45_000);
    assert.deepEqual(sleeps, [45_000, 45_000]);
    assert.ok(watcher.log.read().some((record) => record.event === "poll.failed" && record.code === "GITHUB_SERVER_ERROR"));
  });

  it("waits until a rate limit resets instead of polling in a loop", async () => {
    const resetAt = Math.floor(Date.now() / 1000) + 600;
    const fake = await fakeWith({
      [LISTING]: [{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetAt) }, json: { message: "API rate limit exceeded" } }, { json: { workflow_runs: [] } }]
    });
    const { watcher, sleeps } = loop(fake);
    await watcher.watch(30_000);
    assert.ok((sleeps[0] ?? 0) > 590_000 && (sleeps[0] ?? 0) < 650_000, `paused ${sleeps[0]} ms`);
    assert.equal(sleeps[1], 30_000);
  });

  it("stops on a problem waiting cannot fix: a rejected token", async () => {
    const fake = await fakeWith({ [LISTING]: { status: 401, json: { message: "Bad credentials" } } });
    const { watcher, sleeps } = loop(fake);
    await assert.rejects(watcher.watch(30_000), (error: unknown) => error instanceof GitHubApiError && error.code === "GITHUB_UNAUTHORIZED");
    assert.deepEqual(sleeps, []);
  });
});
