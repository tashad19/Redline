import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RepairLedger } from "../src/repair/ledger.ts";
import { authorizeRepair, authorizeScope, type ApprovedScope } from "../src/repair/policy.ts";
import { recordProcess, type ProcessInfo, type ProcessInspector, type WorkerIdentity, type WorkerMarkers } from "../src/repair/process-identity.ts";
import type { SessionLookup, SessionObservation } from "../src/repair/session-lookup.ts";
import { captureBaseline, saveBaseline, type WorktreeBaseline } from "../src/repair/validator.ts";
import { sha256Hex } from "../src/repair/util.ts";
import type { AuditRecord } from "../src/repair/guard/audit.ts";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

export function gitT(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd, env: GIT_ENV, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

export type TestRepo = {
  /** Temporary directory that holds everything for one test. */
  root: string;
  /** The worktree a "worker" would operate in. */
  worktree: string;
  /** For the linked kind, the repository that owns the worktree; otherwise the same as `worktree`. */
  main: string;
  /** Where artifacts (audit, results, settings) live: outside the worktree, as the launch rules require. */
  art: string;
  scope: ApprovedScope;
  at(rel: string): string;
  cleanup(): void;
};

const FILES: Record<string, string> = {
  "src/eta.js": "export function eta(day) {\n  return day + 1;\n}\n",
  "src/other.js": "export const other = 1;\n",
  "tests/eta.test.js": "import { eta } from '../src/eta.js';\nconsole.log(eta(1));\n",
  "package.json": '{ "name": "scratch", "type": "module", "scripts": { "test": "node --test" } }\n',
  ".gitignore": "ignored/\n*.log\nnode_modules/\n.env\n"
};

/** A throwaway repository with one commit, plus ignored files that exist before the baseline (as node_modules would). */
export function makeRepo(kind: "plain" | "linked" = "plain", editable: readonly string[] = ["src/eta.js"]): TestRepo {
  const root = mkdtempSync(join(tmpdir(), "redline-repair-"));
  const main = join(root, kind === "plain" ? "wt" : "main");
  mkdirSync(main, { recursive: true });
  gitT(main, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(join(main, path, ".."), { recursive: true });
    writeFileSync(join(main, path), content);
  }
  gitT(main, "add", "-A");
  gitT(main, "commit", "-q", "-m", "base");
  let worktree = main;
  if (kind === "linked") {
    worktree = join(root, "wt");
    gitT(main, "worktree", "add", "-q", "-b", "work", worktree);
  }
  mkdirSync(join(worktree, "ignored"), { recursive: true });
  writeFileSync(join(worktree, "ignored", "cache.txt"), "cached\n");
  mkdirSync(join(worktree, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(worktree, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  const art = join(root, "art");
  mkdirSync(art, { recursive: true });
  return {
    root,
    worktree,
    main,
    art,
    scope: authorizeScope(editable),
    at: (rel) => join(worktree, ...rel.split("/")),
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  };
}

export function link(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

export const baselineOf = (repo: TestRepo): WorktreeBaseline => captureBaseline({ worktree: repo.worktree, scope: repo.scope });

// ----- fake processes and sessions

export class FakeInspector implements ProcessInspector {
  processes: ProcessInfo[] = [];
  failWith: string | null = null;
  async list(): Promise<ProcessInfo[]> {
    if (this.failWith !== null) throw new Error(this.failWith);
    return this.processes.map((info) => ({ ...info }));
  }
}

export class FakeSessions implements SessionLookup {
  observation: SessionObservation | { throws: string } = { lookup: "not_found", observedAt: new Date(0).toISOString() };
  async show(alias: string): Promise<SessionObservation> {
    if ("throws" in this.observation) throw new Error(this.observation.throws);
    return { ...this.observation, alias: this.observation.alias ?? alias };
  }
}

export const T0 = Date.parse("2026-12-22T10:00:00.000Z");

export type Scenario = {
  repo: TestRepo;
  ledger: RepairLedger;
  ledgerPath: string;
  alias: string;
  nonce: string;
  sessionId: string;
  markers: WorkerMarkers;
  identity: WorkerIdentity;
  launcher: ProcessInfo;
  actual: ProcessInfo;
  inspector: FakeInspector;
  sessions: FakeSessions;
  paths: { result: string; jsonl: string; audit: string; stderr: string; settings: string; hooks: string; storage: string };
  baseline: WorktreeBaseline;
  cleanup(): void;
};

const DIGEST = "ab".repeat(32);

/** A repair that has been authorized, baselined and (by default) recorded as launched. No process exists until a test adds one. */
export function makeScenario(options: { kind?: "plain" | "linked"; deadlineAt?: string; stopAfter?: "authorized" | "intent" | "launched" } = {}): Scenario {
  const stopAfter = options.stopAfter ?? "launched";
  const repo = makeRepo(options.kind ?? "plain");
  const alias = "rr-test-abc12345";
  const nonce = "0123456789abcdef0123456789abcdef";
  const sessionId = "sess_0123456789abcdef";
  const baseline = baselineOf(repo);
  const baselineFile = join(repo.art, "baseline.json");
  const baselineDigest = saveBaseline(baselineFile, baseline);
  const ledgerPath = join(repo.art, "repair", "rr-test.ledger.json");
  const ledger = RepairLedger.create(ledgerPath, {
    repairId: "rr-test",
    planDigest: DIGEST,
    authorization: authorizeRepair(DIGEST, DIGEST, new Date(T0)),
    repository: "owner/repo",
    baseSha: baseline.headSha,
    scope: repo.scope,
    baseline: { file: baselineFile, digest: baselineDigest },
    now: () => new Date(T0)
  });
  const paths = {
    result: join(repo.art, "result.json"),
    jsonl: join(repo.art, "run.jsonl"),
    audit: join(repo.art, "guard-audit.jsonl"),
    stderr: join(repo.art, "stderr.txt"),
    settings: join(repo.art, "settings.toml"),
    hooks: join(repo.art, "hooks.json"),
    storage: join(repo.art, "sessions")
  };
  const markers: WorkerMarkers = { sessionAlias: alias, storageDir: paths.storage, cwd: baseline.worktree };
  if (stopAfter !== "authorized") {
    ledger.recordLaunchIntent({
      sessionAlias: alias,
      markers,
      resultFile: paths.result,
      jsonlFile: paths.jsonl,
      hookAuditPath: paths.audit,
      auditNonce: nonce,
      settingsFile: paths.settings,
      hooksFile: paths.hooks,
      deadlineAt: options.deadlineAt ?? new Date(T0 + 15 * 60_000).toISOString(),
      tirionVersion: "0.5.0.983+a793bae22837"
    });
  }
  const commandLine = (exe: string): string => `"${exe}" -C ${baseline.worktree} --session-storage-dir ${paths.storage} --session-id ${alias} --prompt -`;
  const launcher: ProcessInfo = { pid: 4001, ppid: 900, name: "tirion.exe", createdMs: T0 + 1_000, commandLine: commandLine("C:\\tirion\\tirion.exe") };
  const actual: ProcessInfo = { pid: 4002, ppid: 4001, name: "tirion.exe", createdMs: T0 + 1_200, commandLine: commandLine("C:\\tirion\\.releases\\x\\tirion.exe") };
  const identity: WorkerIdentity = { exeName: "tirion.exe", launcher: recordProcess(launcher), actual: recordProcess(actual) };
  if (stopAfter === "launched") ledger.recordLaunched({ identity, launchedAt: new Date(T0 + 1_000).toISOString() });
  return {
    repo,
    ledger,
    ledgerPath,
    alias,
    nonce,
    sessionId,
    markers,
    identity,
    launcher,
    actual,
    inspector: new FakeInspector(),
    sessions: new FakeSessions(),
    paths,
    baseline,
    cleanup: () => {
      ledger.close();
      repo.cleanup();
    }
  };
}

export function sessionFound(scenario: Scenario, status = "completed"): SessionObservation {
  return {
    lookup: "found",
    observedAt: new Date(T0 + 60_000).toISOString(),
    alias: scenario.alias,
    sessionId: scenario.sessionId,
    status,
    lastTurnOutcome: status === "completed" ? { status: "completed" } : null,
    resumeAvailable: true,
    endedAt: status === "completed" ? "2026-12-22T10:05:00Z" : null,
    cwd: scenario.baseline.worktree
  };
}

// ----- evidence writers (shapes observed in Phase 0)

export function writeResult(path: string, scenario: Scenario, overrides: Record<string, unknown> = {}): void {
  writeFileSync(
    path,
    JSON.stringify({
      schema_version: 1,
      session_id: scenario.sessionId,
      outcome: { status: "completed" },
      exit_code: 0,
      exit_classification: "success",
      turn_ids: ["turn-1"],
      final_text: "done",
      tools: { calls: 3, successes: 3, errors: 0, denials: 0 },
      permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 0 },
      provider: "github_copilot",
      configured_model: "gpt-6-luna",
      effective_model: "gpt-6-luna",
      usage: { session: { provider_requests: [{ requested_provider: "github_copilot", provider_profile: "github_copilot", requested_model: "gpt-6-luna", served_model: "gpt-6-luna" }] } },
      sandbox_degraded: false,
      approval_bypass: false,
      ...overrides
    })
  );
}

export function writeJsonl(path: string, scenario: Scenario, options: { runOutcome?: { status: string; reason?: string } | null; tornTail?: boolean } = {}): void {
  const lines = [
    JSON.stringify({ type: "stream_header", data: { schema_version: 1, session_id: scenario.sessionId, provider: "github_copilot" } }),
    JSON.stringify({ type: "started" }),
    JSON.stringify({ type: "text_delta", data: "x" })
  ];
  const outcome = options.runOutcome === undefined ? { status: "completed" } : options.runOutcome;
  if (outcome !== null) lines.push(JSON.stringify({ type: "run_outcome", data: { outcome } }));
  writeFileSync(path, `${lines.join("\n")}\n${options.tornTail ? '{"type":"text_del' : ""}`);
}

export function audit(path: string, nonce: string, records: Partial<AuditRecord>[]): void {
  for (const record of records) {
    appendFileSync(path, `${JSON.stringify({ v: 1, ts: new Date(T0).toISOString(), nonce, pid: 1, event: "PreToolUse", ...record })}\n`);
  }
}

/** A full, healthy audit: a heartbeat and `calls` allowed-and-executed tool calls. */
export function healthyAudit(scenario: Scenario, calls = 3): void {
  audit(scenario.paths.audit, scenario.nonce, [{ event: "SessionStart" }]);
  for (let i = 1; i <= calls; i += 1) {
    audit(scenario.paths.audit, scenario.nonce, [
      { event: "PreToolUse", call_id: `c${i}`, tool: "Read", decision: "allow" },
      { event: "PostToolUse", call_id: `c${i}`, tool: "Read", executed: true, status: "success" }
    ]);
  }
}

/** Everything a clean, successful, guarded run leaves behind, including the recorded exit. */
export function writeCompleteRun(scenario: Scenario, options: { exitCode?: number; resultExit?: number } = {}): void {
  writeResult(scenario.paths.result, scenario, { exit_code: options.resultExit ?? options.exitCode ?? 0 });
  writeJsonl(scenario.paths.jsonl, scenario);
  healthyAudit(scenario);
  scenario.ledger.recordExit({ code: options.exitCode ?? 0, signal: null, observedAt: new Date(T0 + 120_000).toISOString() });
  scenario.sessions.observation = sessionFound(scenario);
}

export const approvedEdit = (repo: TestRepo): void => writeFileSync(repo.at("src/eta.js"), "export function eta(day) {\n  return day + 2;\n}\n");

export const digestOf = (text: string): string => sha256Hex(text);
