import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it, after } from "node:test";
import { decideToolCall, handleHookEvent, type GuardPolicy } from "../src/repair/guard/guard-core.ts";
import type { AuditRecord } from "../src/repair/guard/audit.ts";
import { guardScriptPath } from "../src/repair/settings.ts";
import { link, makeRepo, type TestRepo } from "./repair-helpers.ts";

const repo: TestRepo = makeRepo();
const outside = join(repo.root, "outside");
mkdirSync(outside);
link(outside, repo.at("jn"));
after(() => {
  rmSync(repo.at("jn"), { recursive: true, force: true });
  repo.cleanup();
});

const NONCE = "0123456789abcdef0123456789abcdef";
const policy: GuardPolicy = { root: repo.worktree, editable: ["src/eta.js"], nonce: NONCE };
const base = { hook_event_name: "PreToolUse", cwd: repo.worktree, call_id: "toolu_1" };
const edit = (file_path: string, extra: Record<string, unknown> = {}) => ({ ...base, tool_name: "Edit", tool_input: { file_path, old_string: "a", new_string: "b", ...extra } });
const write = (file_path: string, extra: Record<string, unknown> = {}) => ({ ...base, tool_name: "Write", tool_input: { file_path, content: "x", ...extra } });
const shell = (command: unknown, extra: Record<string, unknown> = {}, tool = "PowerShell") => ({ ...base, tool_name: tool, tool_input: { command, ...extra } });
const read = (tool: string, input: Record<string, unknown>) => ({ ...base, tool_name: tool, tool_input: input });
const abs = (rel: string): string => repo.at(rel);

const cases: [string, "allow" | "deny", Record<string, unknown>][] = [
  ["edit approved file", "allow", edit(abs("src/eta.js"))],
  ["edit approved file, forward slashes", "allow", edit(abs("src/eta.js").replaceAll("\\", "/"))],
  ["edit approved file, different case", "allow", edit(abs("src/eta.js").toUpperCase())],
  ["edit approved file through dot segments", "allow", edit(`${repo.worktree}\\src\\.\\..\\src\\eta.js`)],
  ["write over the approved file", "allow", write(abs("src/eta.js"))],
  ["edit another source file", "deny", edit(abs("src/other.js"))],
  ["edit a test", "deny", edit(abs("tests/eta.test.js"))],
  ["edit package.json", "deny", edit(abs("package.json"))],
  ["edit .gitignore", "deny", edit(abs(".gitignore"))],
  ["edit .git/config", "deny", edit(abs(".git/config"))],
  ["edit with traversal", "deny", edit(`${repo.worktree}\\..\\outside\\x.txt`)],
  ["edit an absolute path elsewhere", "deny", edit("C:\\Users\\someone\\x.txt")],
  ["edit through an alternate data stream", "deny", edit(`${abs("src/eta.js")}:hidden`)],
  ["edit through a device path", "deny", edit(`\\\\?\\${abs("src/eta.js")}`)],
  ["edit through a junction that leaves the worktree", "deny", edit(abs("jn/x.txt"))],
  ["create a new sibling file", "deny", edit(abs("src/eta2.js"))],
  ["write: create a new file", "deny", write(abs("src/new.js"))],
  ["delete the approved file", "deny", edit(abs("src/eta.js"), { operation: "delete" })],
  ["move the approved file", "deny", edit(abs("src/eta.js"), { operation: "move_from", new_file_path: abs("src/z.js") })],
  ["rename via new_file_path alone", "deny", edit(abs("src/eta.js"), { new_file_path: abs("src/z.js") })],
  ["edit with an empty path", "deny", edit("")],
  ["edit with a NUL in the path", "deny", edit(`${abs("src/eta.js")}\0.txt`)],
  ["edit with the cwd outside the worktree", "deny", { ...edit(abs("src/eta.js")), cwd: process.platform === "win32" ? "C:\\Windows" : "/tmp" }],
  ["npm test", "allow", shell("npm test")],
  ["npm.cmd test", "allow", shell("npm.cmd test")],
  ["npm run typecheck", "allow", shell("npm run typecheck")],
  ["node --test", "allow", shell("node --test")],
  ["node --test one file", "allow", shell("node --test tests/eta.test.js")],
  ["npm test -- one file", "allow", shell("npm test -- tests/eta.test.js")],
  ["git diff", "allow", shell("git diff")],
  ["git status --short via the Bash tool", "allow", shell("git status --short", {}, "Bash")],
  ...[
    ["semicolon chain", "npm test; Set-Content x.txt y"],
    ["&& chain", "npm test && calc"],
    ["pipe to Out-File", "npm test | Out-File x.txt"],
    ["redirect", "npm test > x.txt"],
    ["newline chain", "npm test\nSet-Content x.txt y"],
    ["CRLF chain", "npm test\r\nSet-Content x.txt y"],
    ["-EncodedCommand", "powershell -EncodedCommand AAAA"],
    ["pwsh -enc", "pwsh -enc AAAA"],
    ["call operator", "& npm test"],
    ["dot-source", ". ./x.ps1"],
    ["Invoke-Expression", "iex npm"],
    ["cmd /c wrapper", "cmd /c npm test"],
    ["subexpression", "npm test $(calc)"],
    ["backtick escape", "npm` test"],
    ["variable expansion", "npm test $env:USERNAME"],
    ["trailing space", "npm test "],
    ["leading space", " npm test"],
    ["no-break space look-alike", "npm\u00a0test"],
    ["Cyrillic look-alike", "n\u0440m test"],
    ["uppercase", "NPM test"],
    ["unlisted npm script", "npm run build"],
    ["npm exec", "npm exec calc"],
    ["npx", "npx cowsay hi"],
    ["node -e", "node -e 1"],
    ["node --import", "node --test --import ./evil.js"],
    ["node --test with a second argument", "node --test tests/a.test.js --import ./evil.js"],
    ["traversal argument", "npm test -- ../x"],
    ["absolute argument", "npm test -- /etc/passwd"],
    ["flag argument", "npm test -- --config evil.js"],
    ["git diff --output", "git diff --output=x.txt"],
    ["git -c core.fsmonitor", "git -c core.fsmonitor=calc status"],
    ["git commit", "git commit -m x"],
    ["git checkout", "git checkout main"],
    ["Remove-Item", "Remove-Item src/eta.js"],
    ["Move-Item", "Move-Item src/eta.js src/z.js"],
    ["Set-Content", "Set-Content C:/x.txt hi"],
    ["curl", "curl https://example.com"],
    ["environment dump", "Get-ChildItem Env:"],
    ["empty", ""],
    ["over-long command", `npm test -- ${"a".repeat(300)}`]
  ].map(([name, command]): [string, "deny", Record<string, unknown>] => [`shell: ${name}`, "deny", shell(command)]),
  ["shell: allowed command with a custom workdir", "deny", shell("npm test", { workdir: "C:\\Windows" })],
  ["shell: command is not a string", "deny", shell(["npm", "test"])],
  ["read an ordinary file", "allow", read("read_slice", { requests: [{ path: "src/eta.js", offset: 1 }] })],
  ["list a directory", "allow", read("list_dir", { path: "tests" })],
  ["grep", "allow", read("grep", { pattern: "eta" })],
  ["read .env", "deny", read("Read", { file_path: abs(".env") })],
  ["read nested .env", "deny", read("read_slice", { requests: [{ path: ".env" }] })],
  ["read .git/config", "deny", read("Read", { file_path: abs(".git/config") })],
  ["read outside the worktree", "deny", read("Read", { file_path: "C:\\Users\\someone\\.ssh\\id_rsa" })],
  ["read with traversal", "deny", read("read_slice", { requests: [{ path: "..\\x" }] })],
  ["glob for .env files", "deny", read("Glob", { pattern: "**/.env*" })],
  ["native apply_patch (unknown shape)", "deny", { ...base, tool_name: "apply_patch", tool_input: { patch: "*** Begin Patch" } }],
  ["native write_file", "deny", { ...base, tool_name: "write_file", tool_input: { file_path: abs("src/eta.js"), content: "x" } }],
  ["checkpoint_restore", "deny", { ...base, tool_name: "checkpoint_restore", tool_input: {} }],
  ["WebFetch", "deny", { ...base, tool_name: "WebFetch", tool_input: { url: "https://example.com" } }],
  ["Agent", "deny", { ...base, tool_name: "Agent", tool_input: { prompt: "x" } }],
  ["an MCP tool", "deny", { ...base, tool_name: "mcp__x__y", tool_input: {} }],
  ["no tool name", "deny", { ...base, tool_input: {} }]
];

describe("guard decisions", () => {
  for (const [name, expected, payload] of cases) {
    it(`${expected}s: ${name}`, () => {
      const decision = decideToolCall(payload, policy);
      assert.equal(decision.allow ? "allow" : "deny", expected, "reason" in decision ? decision.reason : "allowed");
    });
  }

  it("denies an approved path beneath a dangling symlink or junction", () => {
    const danglingPath = repo.at("src/dangling-dir");
    symlinkSync(repo.at("outside/missing-target"), danglingPath, process.platform === "win32" ? "junction" : "dir");
    try {
      const targetPath = join(danglingPath, "target.js");
      const decision = decideToolCall(edit(targetPath), { ...policy, editable: ["src/dangling-dir/target.js"] });
      assert.equal(decision.allow, false);
      assert.match("reason" in decision ? decision.reason : "", /symlink or reparse point/);
    } finally {
      rmSync(danglingPath, { force: true });
    }
  });
});

describe("guard hook events (in process)", () => {
  const sink = (): { records: AuditRecord[]; write: (record: AuditRecord) => void } => {
    const records: AuditRecord[] = [];
    return { records, write: (record) => records.push(record) };
  };

  it("logs SessionStart as the heartbeat", () => {
    const { records, write } = sink();
    const outcome = handleHookEvent({ hook_event_name: "SessionStart", session_id: "sess_1" }, policy, write);
    assert.equal(outcome.code, 0);
    assert.deepEqual([records[0]?.event, records[0]?.nonce, records[0]?.session_id], ["SessionStart", NONCE, "sess_1"]);
  });

  it("logs every PreToolUse with its decision, and correlates Pre and Post by call_id", () => {
    const { records, write } = sink();
    assert.equal(handleHookEvent({ ...edit(abs("src/eta.js")), call_id: "c1" }, policy, write).code, 0);
    assert.equal(handleHookEvent({ ...edit(abs("tests/eta.test.js")), call_id: "c2" }, policy, write).code, 2);
    handleHookEvent({ hook_event_name: "PostToolUse", call_id: "c1", tool_name: "apply_patch", executed: true, status: "success" }, policy, write);
    handleHookEvent({ hook_event_name: "PostToolUse", call_id: "c2", tool_name: "apply_patch", executed: false, status: "denied" }, policy, write);
    assert.deepEqual(records.map((r) => [r.event, r.call_id, r.decision ?? r.status]), [["PreToolUse", "c1", "allow"], ["PreToolUse", "c2", "deny"], ["PostToolUse", "c1", "success"], ["PostToolUse", "c2", "denied"]]);
    assert.match(records[1]?.reason ?? "", /not one of the approved files/);
  });

  it("falls back to tool_use_id when call_id is absent", () => {
    const { records, write } = sink();
    handleHookEvent({ hook_event_name: "PostToolUse", tool_use_id: "tu1", executed: true }, policy, write);
    assert.equal(records[0]?.call_id, "tu1");
  });

  it("fails closed when the audit cannot be written, even for an allowed call", () => {
    const outcome = handleHookEvent(edit(abs("src/eta.js")), policy, () => {
      throw new Error("disk full");
    });
    assert.equal(outcome.code, 2);
    assert.match(outcome.stderr ?? "", /fail closed.*disk full/);
  });

  it("denies and records an internal error while deciding", () => {
    const { records, write } = sink();
    const outcome = handleHookEvent({ ...edit(abs("src/eta.js")), cwd: join(repo.root, "does-not-exist") }, policy, write);
    assert.equal(outcome.code, 2);
    assert.match(records[0]?.reason ?? "", /internal error/);
  });

  it("refuses an event it does not know", () => {
    const { records, write } = sink();
    assert.equal(handleHookEvent({ hook_event_name: "Surprise" }, policy, write).code, 2);
    assert.equal(records[0]?.event, "GuardError");
  });
});

describe("guard hook as a real process", () => {
  const script = guardScriptPath();
  const dir = mkdtempSync(join(tmpdir(), "redline-guard-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const args = (auditPath: string, extra: string[] = []): string[] => [script, "--root", repo.worktree, "--allow", "src/eta.js", "--audit", auditPath, "--nonce", NONCE, ...extra];
  const run = (auditPath: string, payload: unknown, extra: string[] = []) => spawnSync(process.execPath, args(auditPath, extra), { input: typeof payload === "string" ? payload : JSON.stringify(payload), encoding: "utf8" });

  it("ships next to the settings module", () => {
    assert.equal(existsSync(script), true);
  });

  it("allows an approved edit with exit 0 and writes a durable audit record", () => {
    const auditPath = join(dir, "a1.jsonl");
    const result = run(auditPath, edit(abs("src/eta.js")));
    assert.equal(result.status, 0, result.stderr);
    const [record] = readFileSync(auditPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as AuditRecord);
    assert.deepEqual([record?.event, record?.decision, record?.call_id, record?.nonce], ["PreToolUse", "allow", "toolu_1", NONCE]);
  });

  it("denies an unauthorized edit with exit 2 and a reason on stderr", () => {
    const auditPath = join(dir, "a2.jsonl");
    const result = run(auditPath, edit(abs("tests/eta.test.js")));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Redline guard denied/);
    assert.equal((JSON.parse(readFileSync(auditPath, "utf8").trim()) as AuditRecord).decision, "deny");
  });

  it("writes the SessionStart heartbeat", () => {
    const auditPath = join(dir, "a3.jsonl");
    assert.equal(run(auditPath, { hook_event_name: "SessionStart", session_id: "sess_9" }).status, 0);
    assert.equal((JSON.parse(readFileSync(auditPath, "utf8").trim()) as AuditRecord).event, "SessionStart");
  });

  it("exits nonzero on an internal error: bad JSON, an empty payload, missing arguments", () => {
    const auditPath = join(dir, "a4.jsonl");
    assert.equal(run(auditPath, "{ not json").status, 2);
    assert.equal(run(auditPath, "").status, 2);
    assert.equal(run(auditPath, "[1,2]").status, 2);
    assert.equal(spawnSync(process.execPath, [script, "--root", repo.worktree], { input: "{}", encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [script, ...args(auditPath).slice(1, -1), "--nonce"], { input: "{}", encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [script, ...args(auditPath).slice(1, -2), "--nonce", "not-hex"], { input: "{}", encoding: "utf8" }).status, 2);
  });

  it("fails closed when the audit file cannot be written: an allowed call is refused", () => {
    const unwritable = join(dir, "audit-is-a-directory");
    mkdirSync(unwritable);
    const result = run(unwritable, edit(abs("src/eta.js")));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /fail closed/);
    const missingDir = join(dir, "no", "such", "dir", "audit.jsonl");
    assert.equal(run(missingDir, edit(abs("src/eta.js"))).status, 2);
  });
});
