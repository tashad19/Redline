import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { readLog } from "../src/engine/log.ts";
import { checkpointPath } from "../src/engine/checkpoint-store.ts";
import { writeFileAtomic } from "../src/engine/fs-util.ts";
import { PathBoundaryError, pathWithin } from "../src/engine/safe-path.ts";
import { ledgerPath, stateDirectory, type LedgerEntry } from "../src/github/ledger.ts";
import { latestAttemptPointer } from "../src/repair/direct-run.ts";
import { readVerifiedRepairHandoff, repairHandoffPath } from "../src/repair/handoff.ts";
import { latestProposalPath, readDecision } from "../src/repair/review.ts";
import { BASE, REPO, SIGNED_SECRET, TEST_TOKEN, listingEntry, repositoryRoutes, startFakeGitHub, type FakeGitHub, type FakeRoutes } from "./fake-github.ts";
import { projectRoot, runCli, runsDir, startCli } from "./helpers.ts";
import { sampleScript } from "./investigator-helpers.ts";

// These run the real command-line program in child processes against a loopback fake of the GitHub API: no network, no token,
// no model. Where a test says "killed", the process really was terminated, so recovery uses only what reached disk.

const servers: FakeGitHub[] = [];
const dirs: string[] = [];
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const LISTING = `${BASE}/actions/runs`;
async function fakeWith(routes: FakeRoutes): Promise<FakeGitHub> {
  const server = await startFakeGitHub(routes);
  servers.push(server);
  return server;
}
const tempDir = (): string => {
  mkdirSync(runsDir, { recursive: true });
  const dir = mkdtempSync(join(runsDir, "test-cli-"));
  dirs.push(dir);
  return dir;
};
const githubEnv = (fake: FakeGitHub): Record<string, string> => ({ GITHUB_TOKEN: TEST_TOKEN, GITHUB_REPOSITORY: REPO, GITHUB_API_URL: fake.url });
const baseArgs = (dir: string, ...extra: string[]): string[] => ["--github", "--runs-dir", dir, "--model-script", sampleScript, ...extra];
const ledgerOf = (dir: string): Record<string, LedgerEntry> => JSON.parse(readFileSync(ledgerPath(dir, REPO), "utf8")).entries;
const runLog = (dir: string, runId: string) => readLog(join(dir, runId, "execution.log.jsonl"));
const count = (records: { event: string }[], event: string): number => records.filter((record) => record.event === event).length;
const stagesStarted = (records: { event: string; stage?: unknown }[], stage: string): number => records.filter((record) => record.event === "stage.started" && record.stage === stage).length;

async function waitFor(condition: () => boolean, what: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function assertNoSecrets(dir: string, ...outputs: string[]): void {
  const walk = (path: string): string[] => (statSync(path).isDirectory() ? readdirSync(path).flatMap((name) => walk(join(path, name))) : [path]);
  for (const file of walk(dir)) {
    const content = readFileSync(file, "utf8");
    assert.ok(!content.includes(TEST_TOKEN) && !content.includes(SIGNED_SECRET), `${file} contains a secret`);
  }
  for (const output of outputs) assert.ok(!output.includes(TEST_TOKEN) && !output.includes(SIGNED_SECRET), "terminal output contains a secret");
}

describe("github mode: one poll", { concurrency: 4 }, () => {
  it("investigates a real-shaped failure, prints progress, and never repeats it on the next run", { timeout: 120_000 }, async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const dir = tempDir();
    const first = await runCli(baseArgs(dir), githubEnv(fake));
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /repository: acme\/widgets/);
    assert.match(first.stdout, /\[investigator\] Investigator started \(attempt deadline/);
    assert.match(first.stdout, /\[watch\] \d{4}-\d\d-\d\dT[\d:.]+Z run 1001 attempt 1: fix_plan_verified/);
    assert.match(first.stdout, /summary: 1 completed, 0 skipped, 0 failed; 0 already handled/);

    const [entry] = Object.values(ledgerOf(dir));
    assert.equal(entry?.status, "completed");
    const report = readFileSync(join(dir, entry?.redlineRunId ?? "", "morning-report.md"), "utf8");
    assert.match(report, /real GitHub API data/);
    assert.match(report, /Pull request: \[#7 Add bulk discount to cart totals\]/);
    const handoff = readVerifiedRepairHandoff(join(dir, entry?.redlineRunId ?? "", "repair", "handoff.json"));
    assert.equal(handoff.runId, entry?.redlineRunId);
    assert.deepEqual(handoff.eligibilityProblems, []);
    assert.match(report, new RegExp(handoff.planDigest));
    assert.match(report, /This milestone records explicit authorization only; it does not launch Tirion/);
    const log = runLog(dir, entry?.redlineRunId ?? "");
    assert.equal(count(log, "investigator.model_response"), 1);
    assert.ok(log.some((record) => record.event === "process.started" && (record.source as { kind?: string }).kind === "github"));

    const again = await runCli(baseArgs(dir), githubEnv(fake));
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /summary: 0 completed, 0 skipped, 0 failed; 1 already handled/);
    assert.equal(fake.hits(`${BASE}/actions/runs/1001/attempts/1/jobs`), 1, "GitHub was asked for the failure once, across both processes");
    assert.equal(count(runLog(dir, entry?.redlineRunId ?? ""), "investigator.model_response"), 1);
    assertNoSecrets(dir, first.stdout, first.stderr, again.stdout, again.stderr);
    assert.ok(fake.requests.every((request) => request.method === "GET"), "read-only: nothing but GET reached GitHub");
  });

  it("investigates one named run with --github-run, and reports one that is not a finished failure", { timeout: 120_000 }, async () => {
    const fake = await fakeWith({ ...repositoryRoutes([{ runId: 1001 }]), [`${BASE}/actions/runs/1001`]: { json: listingEntry({ runId: 1001 }) } });
    fake.routes[`${BASE}/actions/runs/77`] = { json: { ...listingEntry({ runId: 77 }), status: "in_progress", conclusion: null } };
    const dir = tempDir();
    const running = await runCli(baseArgs(dir, "--github-run", "77"), githubEnv(fake));
    assert.equal(running.code, 0, running.stderr);
    assert.match(running.stdout, /run 77 is in_progress, not a finished failure/);
    const done = await runCli(baseArgs(dir, "--github-run", "1001"), githubEnv(fake));
    assert.equal(done.code, 0, done.stderr);
    assert.match(done.stdout, /summary: 1 completed/);
  });

  it("exits 3 when an investigation fails, so a scheduler notices, and 4 when GitHub rejects the token", { timeout: 120_000 }, async () => {
    const routes = repositoryRoutes([{ runId: 1001 }]);
    const fake = await fakeWith(routes);
    const failing = tempDir();
    const dir = tempDir();
    const script = join(failing, "failing-script.json");
    writeFileSync(script, JSON.stringify({ turns: [{ error: "503 model down" }, { error: "503 model down" }, { error: "503 model down" }] }));
    const failed = await runCli(["--github", "--runs-dir", dir, "--model-script", script], githubEnv(fake));
    assert.equal(failed.code, 3, failed.stdout + failed.stderr);
    assert.match(failed.stdout, /summary: 0 completed, 0 skipped, 1 failed/);
    assert.match(failed.stdout, /INVESTIGATOR_PROVIDER_ERROR/);
    assert.equal(Object.values(ledgerOf(dir))[0]?.status, "failed");

    const rejected = await fakeWith({ [LISTING]: { status: 401, json: { message: `Bad credentials ${TEST_TOKEN}` } } });
    const unauthorised = await runCli(baseArgs(tempDir()), githubEnv(rejected));
    assert.equal(unauthorised.code, 4);
    assert.match(unauthorised.stderr, /GITHUB_UNAUTHORIZED/);
    assertNoSecrets(dir, failed.stdout, failed.stderr, unauthorised.stdout, unauthorised.stderr);
  });

  it("reports a rate limit that will not reset soon instead of hanging", { timeout: 120_000 }, async () => {
    const resetAt = Math.floor(Date.now() / 1000) + 3_600;
    const fake = await fakeWith({ [LISTING]: { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetAt) }, json: { message: "API rate limit exceeded" } } });
    const result = await runCli(baseArgs(tempDir()), githubEnv(fake));
    assert.equal(result.code, 4);
    assert.match(result.stderr, /GITHUB_RATE_LIMITED/);
    assert.match(result.stderr, /resets at/);
  });
});

describe("github mode: usage and configuration errors", { concurrency: 4 }, () => {
  it("rejects run directories outside the project, including symlink escapes", async () => {
    const outside = mkdtempSync(join(tmpdir(), "redline-outside-"));
    dirs.push(outside);
    const inside = tempDir();
    const link = join(inside, "outside");
    symlinkSync(outside, link, "junction");

    for (const dir of [outside, `${resolve(projectRoot)}-outside`, join(projectRoot, "..", "outside"), join(link, "new")]) {
      const result = await runCli(["--export-repair-handoff", "--run-id", "test", "--runs-dir", dir]);
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, /must remain within the allowed directory/, dir);
    }

    symlinkSync(outside, join(inside, "escaped-run"), "junction");
    const result = await runCli(["--export-repair-handoff", "--run-id", "escaped-run", "--runs-dir", inside]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /must remain within the allowed directory/);

    const allowed = await runCli(["--export-repair-handoff", "--run-id", "test", "--runs-dir", join(inside, "new")]);
    assert.match(allowed.stderr, /has no workflow checkpoint/);
  });

  it("checks lexical containment before accessing a target and permits links within the boundary", () => {
    const inside = tempDir();
    const child = join(inside, "child");
    mkdirSync(child);
    symlinkSync(child, join(inside, "internal-link"), "junction");

    assert.throws(() => pathWithin(inside, `${inside}-outside\u0000`), PathBoundaryError);
    assert.equal(pathWithin(inside, join(inside, "internal-link", "new", "file")), join(child, "new", "file"));

    const outside = mkdtempSync(join(tmpdir(), "redline-outside-"));
    dirs.push(outside);
    symlinkSync(outside, join(inside, "outside-link"), "junction");
    assert.throws(() => pathWithin(inside, join(inside, "outside-link", "new", "file")), PathBoundaryError);
  });

  it("rejects links that redirect checkpoint and repair pointer paths", (t) => {
    const outside = mkdtempSync(join(tmpdir(), "redline-outside-"));
    dirs.push(outside);
    const inside = tempDir();
    symlinkSync(outside, join(inside, "repair"), "junction");
    assert.throws(() => latestAttemptPointer(inside), PathBoundaryError);
    assert.throws(() => repairHandoffPath(inside), PathBoundaryError);
    symlinkSync(outside, join(inside, "directory-link.json.tmp"), "junction");
    assert.throws(() => writeFileAtomic(join(inside, "directory-link.json"), "{}"), PathBoundaryError);
    symlinkSync(outside, join(inside, "decision.json"), "junction");
    assert.throws(() => readDecision(inside), PathBoundaryError);

    const target = join(outside, "checkpoint.json");
    writeFileSync(target, "{}");
    try {
      symlinkSync(target, join(inside, "checkpoint.json"), "file");
    } catch (error) {
      if (process.platform !== "win32" || !(error instanceof Error && "code" in error && (error.code === "EPERM" || error.code === "EACCES"))) throw error;
      t.diagnostic("File symlinks unavailable; checkpoint and temporary-file link checks skipped");
      return;
    }
    assert.throws(() => checkpointPath(inside), PathBoundaryError);
    symlinkSync(target, join(inside, "record.json.tmp"), "file");
    assert.throws(() => writeFileAtomic(join(inside, "record.json"), "{}"), PathBoundaryError);
    assert.equal(readFileSync(target, "utf8"), "{}");
  });

  it("rejects a repair proposal pointer outside the run", () => {
    const inside = tempDir();
    const repairDir = join(inside, "repair");
    mkdirSync(repairDir);
    writeFileSync(join(repairDir, "latest-attempt.json"), JSON.stringify({ proposal: join(tmpdir(), "outside-proposal.json") }));
    assert.throws(() => latestProposalPath(inside), PathBoundaryError);
  });

  it("does not echo invalid command-line inputs in errors", async () => {
    const secret = "sensitive-test-value";
    for (const [args, message] of [
      [[`--${secret}`], /unknown option/],
      [[secret], /unexpected positional argument/],
      [["--model", secret], /invalid model/],
      [["--run-id", `${secret}/invalid`, "--model-script", sampleScript], /run id must be/],
      [["--run-repair", "--run-id", `${secret}/invalid`], /run id must be/],
      [["--export-repair-handoff", "--run-id", `${secret}/invalid`], /run id must be/],
      [["--authorize-repair", "digest", "--run-id", `${secret}/invalid`], /run id must be/]
    ] as const) {
      const result = await runCli([...args]);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, message);
      assert.ok(!result.stderr.includes(secret));
      assert.ok(!result.stdout.includes(secret));
    }
  });

  it("explains missing or malformed GitHub settings (exit 2) and conflicting options, without contacting GitHub", { timeout: 120_000 }, async () => {
    const fake = await fakeWith({});
    const dir = tempDir();
    const noToken = await runCli(baseArgs(dir), { GITHUB_REPOSITORY: REPO, GITHUB_API_URL: fake.url });
    assert.equal(noToken.code, 2);
    assert.match(noToken.stderr, /GITHUB_TOKEN is not set/);
    const noRepo = await runCli(baseArgs(dir), { GITHUB_TOKEN: TEST_TOKEN, GITHUB_API_URL: fake.url });
    assert.equal(noRepo.code, 2);
    assert.match(noRepo.stderr, /GITHUB_REPOSITORY is not set/);
    const badRepo = await runCli(baseArgs(dir), { ...githubEnv(fake), GITHUB_REPOSITORY: "../../etc" });
    assert.equal(badRepo.code, 2);
    assert.match(badRepo.stderr, /owner\/repository/);
    const insecure = await runCli(baseArgs(dir), { ...githubEnv(fake), GITHUB_API_URL: "http://api.example.com" });
    assert.equal(insecure.code, 2);
    assert.match(insecure.stderr, /must be https/);
    const interval = await runCli(baseArgs(dir, "--poll-interval-seconds", "1"), githubEnv(fake));
    assert.equal(interval.code, 2);
    assert.match(interval.stderr, /between 10 and 3600/);
    assert.equal(fake.requests.length, 0);
    assert.ok(!existsSync(join(dir, "_state", "github", "acme__widgets.ledger.json")), "nothing is recorded for a run that never started");
    assertNoSecrets(dir, noToken.stderr, noRepo.stderr, badRepo.stderr, insecure.stderr);

    for (const [args, pattern] of [
      [["--github", "--fixture", "x.json"], /--fixture does not apply/],
      [["--github", "--run-id", "abc"], /--run-id does not apply/],
      [["--watch"], /--watch needs --github/],
      [["--github-run", "5"], /--github-run needs --github/],
      [["--github", "--watch", "--github-run", "5"], /either --watch or --github-run/]
    ] as const) {
      const result = await runCli([...args], githubEnv(fake));
      assert.equal(result.code, 2, args.join(" "));
      assert.match(result.stderr, pattern);
    }
  });

  it("leaves the sample-fixture mode exactly as it was", { timeout: 120_000 }, async () => {
    const dir = tempDir();
    const result = await runCli(["--run-id", "fixture-mode", "--runs-dir", dir, "--model-script", sampleScript]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /status:\s+succeeded/);
    assert.match(readFileSync(join(dir, "fixture-mode", "morning-report.md"), "utf8"), /sample-fixture \(fictional; not fetched from GitHub\)/);
    assert.ok(!existsSync(join(dir, "_state")), "fixture mode creates no GitHub state");
  });

  it("generates a timestamped default run id", { timeout: 120_000 }, async () => {
    const dir = tempDir();
    const result = await runCli(["--runs-dir", dir, "--model-script", sampleScript]);
    assert.equal(result.code, 0, result.stderr);
    const match = /run id:\s+(spike-\d{8}-\d{6})/.exec(result.stdout);
    assert.ok(match?.[1]);
    assert.ok(existsSync(join(dir, match[1], "morning-report.md")));
  });
});

describe("github mode: killed processes recover without duplicating work", { concurrency: 3 }, () => {
  async function killedDuring(stage: string): Promise<{ fake: FakeGitHub; dir: string; redlineRunId: string }> {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const dir = tempDir();
    const crashed = await runCli(baseArgs(dir, "--crash-during", stage), githubEnv(fake));
    assert.notEqual(crashed.code, 0, "the process must not exit cleanly");
    const [entry] = Object.values(ledgerOf(dir));
    assert.equal(entry?.status, "processing", "the ledger records that the run was in flight when the process died");
    assert.ok(existsSync(join(stateDirectory(dir), "acme__widgets.lock")), "the kill left its lock behind");
    assertNoSecrets(dir, crashed.stdout, crashed.stderr);
    return { fake, dir, redlineRunId: entry?.redlineRunId ?? "" };
  }

  it("is killed during investigation, restarts, and finishes without fetching or investigating twice", { timeout: 180_000 }, async () => {
    const { fake, dir, redlineRunId } = await killedDuring("investigate_failure");
    assert.equal(fake.hits(`${BASE}/actions/runs/1001/attempts/1/jobs`), 1, "GitHub was read before the crash");
    const checkpoint = JSON.parse(readFileSync(join(dir, redlineRunId, "checkpoint.json"), "utf8")).checkpoint;
    assert.ok(checkpoint.completedNodeIds.includes("load_failure"), "the GitHub data was checkpointed");
    assert.equal(checkpoint.state.nodes.load_failure.content.source.kind, "github-api");

    const resumed = await runCli(baseArgs(dir), githubEnv(fake));
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stdout, /resuming workflow run 1001 attempt 1/);
    assert.match(resumed.stdout, /summary: 1 completed/);
    const log = runLog(dir, redlineRunId);
    assert.equal(stagesStarted(log, "load_failure"), 1, "ingestion is not repeated");
    assert.equal(stagesStarted(log, "investigate_failure"), 2, "the interrupted stage runs again");
    assert.equal(count(log, "investigator.model_response"), 1, "the model was called once in total");
    assert.equal(fake.hits(`${BASE}/actions/runs/1001/attempts/1/jobs`), 1);
    assert.equal(Object.values(ledgerOf(dir))[0]?.status, "completed");
    assert.match(readFileSync(join(dir, redlineRunId, "morning-report.md"), "utf8"), /1 resumed from a checkpoint/);
    assertNoSecrets(dir, resumed.stdout, resumed.stderr);
  });

  it("is killed during ingestion itself, restarts, and ingests exactly once", { timeout: 180_000 }, async () => {
    const { fake, dir, redlineRunId } = await killedDuring("load_failure");
    assert.equal(fake.hits(`${BASE}/actions/runs/1001/attempts/1/jobs`), 0, "it died before reading the failure");
    const resumed = await runCli(baseArgs(dir), githubEnv(fake));
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(fake.hits(`${BASE}/actions/runs/1001/attempts/1/jobs`), 1);
    assert.equal(stagesStarted(runLog(dir, redlineRunId), "load_failure"), 2);
    assert.equal(Object.values(ledgerOf(dir))[0]?.status, "completed");
  });

  it("is killed while polling GitHub, restarts, and investigates the failure exactly once", { timeout: 180_000 }, async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const listing = fake.routes[LISTING] as object;
    fake.routes[LISTING] = [{ hang: true }, listing as never];
    const dir = tempDir();

    const polling = startCli(baseArgs(dir), githubEnv(fake));
    await waitFor(() => fake.hits(LISTING) >= 1, "the child to be polling GitHub");
    polling.child.kill();
    await polling.done;

    const events = readLog(join(stateDirectory(dir), "acme__widgets.watch.log.jsonl")).map((record) => record.event);
    assert.ok(events.includes("poll.started") && !events.includes("poll.listed"), "it died in the middle of polling");
    assert.equal(existsSync(ledgerPath(dir, REPO)), false, "nothing had been claimed yet");
    assert.ok(existsSync(join(stateDirectory(dir), "acme__widgets.lock")), "the kill left its lock behind");

    const recovered = await runCli(baseArgs(dir), githubEnv(fake));
    assert.equal(recovered.code, 0, recovered.stderr);
    assert.match(recovered.stdout, /summary: 1 completed/);
    const [entry] = Object.values(ledgerOf(dir));
    assert.equal(entry?.status, "completed");
    assert.equal(count(runLog(dir, entry?.redlineRunId ?? ""), "investigator.model_response"), 1);
    assert.equal(fake.hits(`${BASE}/actions/runs/1001/attempts/1/jobs`), 1);
    assertNoSecrets(dir, recovered.stdout, recovered.stderr);
  });

  it("refuses to start while another watcher is alive for the same repository", { timeout: 180_000 }, async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const listing = fake.routes[LISTING] as object;
    fake.routes[LISTING] = [{ hang: true }, listing as never];
    const dir = tempDir();
    const first = startCli(baseArgs(dir), githubEnv(fake));
    await waitFor(() => fake.hits(LISTING) >= 1, "the first watcher to be polling");

    const second = await runCli(baseArgs(dir), githubEnv(fake));
    assert.equal(second.code, 2);
    assert.match(second.stderr, /already working on this repository/);
    first.child.kill();
    await first.done;
  });
});

describe("github mode: watching", () => {
  it("keeps polling at the configured interval and investigates a failure only once", { timeout: 180_000 }, async () => {
    const fake = await fakeWith(repositoryRoutes([{ runId: 1001 }]));
    const dir = tempDir();
    const watching = startCli(baseArgs(dir, "--watch", "--poll-interval-seconds", "10"), githubEnv(fake));
    await waitFor(() => fake.hits(LISTING) >= 2 && Object.values(existsSync(ledgerPath(dir, REPO)) ? ledgerOf(dir) : {}).some((entry) => entry.status === "completed"), "two polls and a completed investigation", 120_000);
    watching.child.kill();
    const { stdout } = await watching.done;

    assert.match(stdout, /watching every 10 s/);
    assert.equal(fake.hits(`${BASE}/actions/runs/1001/attempts/1/jobs`), 1);
    const events = readLog(join(stateDirectory(dir), "acme__widgets.watch.log.jsonl")).map((record) => record.event);
    assert.equal(events.filter((event) => event === "poll.started").length >= 2, true);
    assert.equal(events.filter((event) => event === "run.completed").length, 1);
    assertNoSecrets(dir, stdout);
  });
});
