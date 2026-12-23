import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { MorningReport } from "../src/engine/types.ts";
import type { RepairProposal } from "../src/repair/direct-run.ts";
import { runCli, runsDir } from "./helpers.ts";

const STAMP = "2026-12-20T17:47:11.116Z";
const RUN = "gh-widget-9001-a1-abc123";

// Only the freshly created directory is ever removed; it must be inside the CLI's project boundary.
async function withRuns(test: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(runsDir, "test-night-digest-"));
  try {
    await test(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function put(dir: string, relative: string, contents: string): string {
  const path = join(dir, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, { flag: "wx" });
  return path;
}

function report(dir: string, runId: string, headline: string, source: string): string[] {
  const markdownPath = join(dir, runId, "morning-report.md");
  const markdown = `# Redline Morning Report\n\nRun \`${runId}\` · generated ${STAMP}\n\n${source}\n\n**${headline}**\n`;
  const value: MorningReport = {
    runId, generatedAt: STAMP, outcome: "fix_plan_verified", headline,
    counts: { failuresInvestigated: 1, plansVerified: 1, escalated: 0 },
    history: { processes: 1, resumes: 0, reexecutedStages: [], investigatorModelCalls: 1 },
    markdownPath, markdown
  };
  return [put(dir, `${runId}/morning-report.json`, JSON.stringify(value)), put(dir, `${runId}/morning-report.md`, markdown)];
}

function proposal(dir: string, attempt: string, status: RepairProposal["repair"]["status"], headline: string): string {
  const p: RepairProposal = {
    format: "redline-repair-proposal", version: 1, generatedAt: STAMP, runId: RUN,
    repairId: `rr-${attempt}`, planDigest: "a".repeat(64), readiness: "needs_attention", headline,
    ci: { repository: "acme/widget", workflow: "CI", runId: 9001, runUrl: "https://github.com/acme/widget/actions/runs/9001", attempt: 1, job: "verify", failedStep: "Test", command: null, commit: "b".repeat(40), branch: "fix/widget", pullRequest: null },
    failureSummary: "widget tests failed",
    diagnosis: { category: "test", confidence: 0.9, rootCause: "widget defect", evidence: [], recommendedAction: "attempt_repair", investigator: { agent: "failure-investigator", provider: "scripted", model: null, kind: "scripted" } },
    implicated: { files: [], functions: [], functionsSource: "git", localization: [] },
    plan: { action: "attempt_fix", risk: "medium", rule: "test-fix-with-reproduction", summary: "repair widget", expectedFiles: [], requiredVerification: [], safetyRationale: "review required" },
    repair: {
      status, reasons: [], steps: [], isolation: [],
      worker: { launched: false, provider: "github_copilot", model: "test", command: null, sessionId: null, exitCode: null, timedOut: false, durationMs: null, outcomeStatus: null, toolCalls: null, configuredModel: null, effectiveModel: null, providerRequests: null, guard: null, evidenceProblems: [], successful: false, stderrTail: "", launchDigest: null },
      changedFiles: [], diff: "", diffTruncated: false, diffSha256: null, patchPath: null, validation: null, authoritativeRepository: null, workspace: null
    },
    tests: { before: [], after: [], reproduced: null, summary: "not run" },
    sonar: { status: "not_configured", projectKey: null, host: null, fetchedAt: null, analysisKind: "none", analysisOfFailingCommit: false, analysisOfRepair: false, statement: "not consulted", lines: [] },
    risk: { planned: "medium", classification: "medium", reasons: [], escalation: [] },
    approval: { required: true, state: "pending", note: "No changes applied." }
  };
  return put(dir, `${RUN}/repair/attempts/${attempt}/proposal.json`, JSON.stringify(p));
}

function watchRecord(event: string, data: Record<string, unknown> = {}): Record<string, unknown> {
  return { ts: STAMP, pid: 1234, runId: "watch-acme-widget", event, ...data };
}

async function digest(dir: string): Promise<{ html: string; stdout: string; stderr: string }> {
  const result = await runCli(["--night-digest", "--runs-dir", dir]);
  assert.equal(result.code, 0, `digest command failed: ${result.stdout}\n${result.stderr}`);
  return { html: readFileSync(join(dir, "night-digest.html"), "utf8"), stdout: result.stdout, stderr: result.stderr };
}

// Only for semantic text assertions: no DOM or HTML parser dependency is needed.
function text(html: string): string {
  return html.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x([\da-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&(lt|gt|quot|apos|amp);/gi, (_, name: string) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name.toLowerCase()] ?? "")
    .replace(/\s+/g, " ");
}

function assertSelfContained(html: string): void {
  assert.match(html, /<!doctype html|<html\b/i);
  assert.doesNotMatch(html, /<(?:script|img|iframe|object|embed|audio|video|source)\b[^>]*\b(?:src|data)\s*=/i);
  assert.doesNotMatch(html, /<link\b[^>]*\bhref\s*=/i);
  assert.doesNotMatch(html, /@import\b/i);
  for (const match of html.matchAll(/url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/gi)) {
    assert.match(match[2] ?? "", /^(?:data:|#)/i, "CSS must not fetch another file");
  }
}

describe("night digest CLI", () => {
  it("restricts styling to its own hashed stylesheet, with no inline style attributes or 'unsafe-inline'", async () => withRuns(async (dir) => {
    const files = report(dir, RUN, "Widget incident diagnosis", "> Source: **real GitHub API data** for `acme/widget` run 9001 (attempt 1), fetched read-only.");
    files.push(put(dir, "_state/github/acme__widget.watch.log.jsonl", [
      watchRecord("watch.started"),
      watchRecord("run.completed", { runId: 9001, attempt: 1, redlineRunId: RUN, outcome: "fix_plan_verified", mode: "fresh" }),
      watchRecord("watch.stopped", { ts: "2026-12-20T23:47:11.116Z" })
    ].map((record) => JSON.stringify(record)).join("\n") + "\n"));
    const { html } = await digest(dir);
    const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1] ?? "";
    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)];
    assert.equal(styles.length, 1);
    const hash = createHash("sha256").update(styles[0]?.[1] ?? "", "utf8").digest("base64");
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/);
    assert.match(policy, /default-src 'none'/);
    assert.ok(policy.includes(`style-src 'sha256-${hash}';`), policy);
    assert.doesNotMatch(html, /\sstyle\s*=/i);
    assert.match(styles[0]?.[1] ?? "", /\.w-\d+(?:p\d+)? \{ width: \d+(?:\.\d+)?%; \}/);
    assert.match(styles[0]?.[1] ?? "", /\.l-\d+(?:p\d+)? \{ left: \d+(?:\.\d+)?%; \}/);
  }));

  it("writes a self-contained digest for an empty runs directory", async () => withRuns(async (dir) => {
    const { html } = await digest(dir);
    assertSelfContained(html);
    assert.ok(text(html).trim().length > 0);
    assert.equal((await digest(dir)).html, html, "unchanged inputs must generate identical bytes");
  }));

  it("summarizes watch events, reports, repair attempts and explicitly labels fictional fixtures", async () => withRuns(async (dir) => {
    const files = report(dir, RUN, "Widget incident diagnosis", "> Source: **real GitHub API data** for `acme/widget` run 9001 (attempt 1), fetched read-only.");
    files.push(...report(dir, "fixture-demo", "Fictional example diagnosis", "> Engine spike: the incident below is **sample-fixture (fictional; not fetched from GitHub)**."));
    const older = "20261220-174500-aaa111";
    const newer = "20261220-174700-bbb222";
    files.push(proposal(dir, older, "worker_failed", "First repair failed"));
    const latest = proposal(dir, newer, "scope_violation", "Second repair needs attention");
    files.push(latest);
    files.push(put(dir, `${RUN}/repair/latest-attempt.json`, JSON.stringify({ attempt: newer, proposal: latest })));
    const completed = watchRecord("run.completed", { runId: 9001, attempt: 1, redlineRunId: RUN, outcome: "fix_plan_verified", mode: "fresh", report: join(dir, RUN, "morning-report.md") });
    const failed = watchRecord("run.failed", { runId: 9002, attempt: 1, redlineRunId: "gh-widget-9002-a1-abc123", failures: 1, willRetry: true, reason: "WATCH_ONLY_FAILURE" });
    const records = [watchRecord("poll.started", { lookbackHours: 24, since: "2026-12-19T17:47:11.116Z" }),
      watchRecord("run.started", { runId: 9001, attempt: 1, redlineRunId: RUN, workflow: "CI", resumed: false, previousStatus: null }), completed, failed];
    const watch = put(dir, "_state/github/acme__widget.watch.log.jsonl", records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    files.push(watch);
    const before = new Map(files.map((file) => [file, readFileSync(file, "utf8")]));
    const first = await digest(dir);
    assertSelfContained(first.html);
    const content = text(first.html);
    assert.ok(content.includes("9001"), "the watched incident is represented");
    assert.ok(content.includes("9002"), "a watch-only failure is not lost");
    assert.ok(content.includes("Widget incident diagnosis"), "the morning report is represented");
    assert.ok(content.includes("fixture-demo"), "the fixture run is represented");
    assert.match(content, /fixture|fictional/i, "fixture data must not be presented as real GitHub data");
    assert.match(content, /scope[\s_-]+violation/i, "the latest repair outcome is represented");
    assert.match(content, /worker[\s_-]+failed/i, "the earlier repair outcome is represented");
    for (const [file, contents] of before) assert.equal(readFileSync(file, "utf8"), contents, `input changed: ${file}`);
    assert.equal((await digest(dir)).html, first.html, "re-running does not change the digest");
    appendFileSync(watch, `${JSON.stringify(completed)}\n${JSON.stringify(failed)}\n`);
    const duplicateContent = text((await digest(dir)).html);
    const occurrences = (value: string): number => value.split("9002").length - 1;
    assert.equal(occurrences(duplicateContent), occurrences(content), "a duplicate watch event does not create another occurrence of the watch-only incident");
  }));

  it("keeps valid records when JSONL is torn or other artifacts are malformed", async () => withRuns(async (dir) => {
    report(dir, RUN, "Surviving incident diagnosis", "> Source: **real GitHub API data** for `acme/widget` run 9001 (attempt 1), fetched read-only.");
    const first = watchRecord("run.started", { runId: 9001, attempt: 1, redlineRunId: RUN, workflow: "CI", resumed: false, previousStatus: null });
    const last = watchRecord("run.failed", { runId: 9003, attempt: 2, redlineRunId: "gh-widget-9003-a2-abc123", failures: 1, willRetry: true, reason: "separate failure" });
    const path = put(dir, "_state/github/acme__widget.watch.log.jsonl", `${JSON.stringify(first)}\nnot-json\n${JSON.stringify(last)}\n{"event":"run.completed"`);
    put(dir, "broken-report/morning-report.json", '{"runId":');
    put(dir, `${RUN}/repair/attempts/20261220-170000-bad000/proposal.json`, "{not valid json");
    put(dir, "empty-report/morning-report.json", "");
    const before = readFileSync(path, "utf8");
    const { html } = await digest(dir);
    const content = text(html);
    assert.ok(content.includes("9001"));
    assert.ok(content.includes("9003"), "a valid record after a malformed line is still read");
    assert.ok(content.includes("Surviving incident diagnosis"));
    assert.equal(readFileSync(path, "utf8"), before, "a torn log is never repaired or truncated by the digest");
  }));

  it("requires a directory and refuses to combine digest mode with investigation or repair", async () => withRuns(async (dir) => {
    const missing = await runCli(["--night-digest"]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /requires --runs-dir/i);
    for (const extra of [["--github"], ["--run-repair"], ["--model", "ollama:qwen3:4b"]]) {
      const result = await runCli(["--night-digest", "--runs-dir", dir, ...extra]);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /cannot be used with --night-digest/i);
    }
  }));

  it("renders untrusted text inertly and does not expose credentials", async () => withRuns(async (dir) => {
    const githubToken = "ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ1234";
    const sonarToken = "sqp_0123456789abcdef0123456789abcdef01234567";
    const payload = `<img src=x onerror=alert(1)>`;
    const headline = `VISIBLE_UNTRUSTED ${payload} GITHUB_TOKEN=${githubToken} SONAR_TOKEN=${sonarToken}`;
    report(dir, RUN, headline, "> Source: **real GitHub API data** for `acme/widget` run 9001 (attempt 1), fetched read-only.");
    put(dir, "_state/github/acme__widget.watch.log.jsonl", `${JSON.stringify(watchRecord("run.completed", { runId: 9001, attempt: 1, redlineRunId: RUN, outcome: "fix_plan_verified", mode: "fresh", report: join(dir, RUN, "morning-report.md") }))}\n`);
    const result = await digest(dir);
    const combined = result.html + result.stdout + result.stderr;
    assert.ok(text(result.html).includes("VISIBLE_UNTRUSTED"), "the untrusted report is actually represented");
    assert.doesNotMatch(result.html, /<img\b/i, "report text must not become an active element");
    assert.doesNotMatch(result.html, /<[^>]+\bonerror\s*=/i);
    assert.ok(!combined.includes(githubToken), "GitHub token was exposed");
    assert.ok(!combined.includes(sonarToken), "Sonar token was exposed");
    assertSelfContained(result.html);
  }));
});
