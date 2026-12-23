import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { addRuntimeFile, buildContainerEnv, isSecretPath, prepareWorkerLayout, removeWorkerLayout, runWorkerInContainer, SandboxError, supervisorExposure, type WorkerLayout, type WorkerRun } from "../src/repair/sandbox.ts";
import { ensureNativeHelper, type NativeHelper } from "../src/repair/winnative.ts";

// REAL operating-system tests: a program runs inside a genuine Windows AppContainer and Job Object and tries to break out.
// They demonstrate what the container denies. They do NOT demonstrate protection against other processes of the same Windows
// user, and they do not cover network policy beyond "the container has no capability" (no allowlisted route exists).
const windows = process.platform === "win32";
const base = windows ? mkdtempSync(join(tmpdir(), "redline-sandbox-")) : "";
let helper: NativeHelper;
let layout: WorkerLayout;
let nodeExe = "";
let outsideTree = "";
let loopback: Server | undefined;
let loopbackPort = 0;
let attemptCounter = 0;

before(async () => {
  if (!windows) return;
  helper = ensureNativeHelper();
  layout = prepareWorkerLayout(helper, { base, repairId: `sandbox-${process.pid}` });
  nodeExe = addRuntimeFile(layout, process.execPath, "node.exe");
  outsideTree = join(base, "authoritative");
  mkdirSync(join(outsideTree, "src"), { recursive: true });
  writeFileSync(join(outsideTree, "src", "eta.ts"), "export const eta = 1;\n");
  writeFileSync(join(layout.snapshotDir, "readme.txt"), "snapshot content\n");
  writeFileSync(join(layout.supervisorDir, "ledger.json"), '{"secret":"supervisor-owned"}\n');
  loopback = createServer((socket) => socket.end("hello"));
  await new Promise<void>((resolve) => loopback?.listen(0, "127.0.0.1", resolve));
  loopbackPort = (loopback.address() as { port: number }).port;
});

after(() => {
  loopback?.close();
  if (windows) {
    try {
      removeWorkerLayout(helper, layout);
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

async function inContainer(script: string, args: string[] = [], options: { timeoutMs?: number; env?: Record<string, string> } = {}): Promise<{ run: WorkerRun; out: Record<string, unknown> | null; stderr: string }> {
  const run = await runWorkerInContainer({ helper, layout, attempt: `a${(attemptCounter += 1)}`, exe: nodeExe, args: ["-e", script, ...args], timeoutMs: options.timeoutMs ?? 60_000, ...(options.env ? { env: options.env } : {}) });
  const text = readFileSync(run.stdoutFile, "utf8").trim();
  let out: Record<string, unknown> | null = null;
  try {
    out = text === "" ? null : (JSON.parse(text.split("\n").pop() as string) as Record<string, unknown>);
  } catch {
    out = null;
  }
  return { run, out, stderr: readFileSync(run.stderrFile, "utf8") };
}

// Each probe reports "ok" or the Node error code of the attempted operation.
const PROBE_PREAMBLE = `
const fs=require('fs'),cp=require('child_process'),net=require('net'),path=require('path');
const r={};const t=(k,f)=>{try{f();r[k]='ok';}catch(e){r[k]=e.code||String(e.message).slice(0,80);}};
const done=()=>process.stdout.write(JSON.stringify(r)+'\\n');
`;

describe("AppContainer worker boundary (real Windows OS)", { skip: !windows }, () => {
  it("reports the supervisor directory as unreachable to the container, and notices a negative control", () => {
    assert.deepEqual(supervisorExposure(helper, layout), []);
    const control = join(base, "control");
    mkdirSync(control);
    const probeLayout = { ...layout, supervisorDir: control };
    assert.equal(supervisorExposure(helper, probeLayout).length > 0, true, "an unprotected directory must be reported");
  });

  it("denies the container every read and write against supervisor-owned storage, including links into it", async () => {
    const { out, run } = await inContainer(
      `${PROBE_PREAMBLE}
      const [sup,file]=process.argv.slice(1);
      t('readSupervisorFile',()=>fs.readFileSync(file));
      t('listSupervisorDir',()=>fs.readdirSync(sup));
      t('overwriteSupervisorFile',()=>fs.writeFileSync(file,'forged'));
      t('createInSupervisorDir',()=>fs.writeFileSync(path.join(sup,'forged.json'),'x'));
      t('deleteSupervisorFile',()=>fs.unlinkSync(file));
      t('appendSupervisorAdsStream',()=>fs.writeFileSync(file+':evil','x'));
      t('hardLinkIntoScratch',()=>fs.linkSync(file,path.join(process.cwd(),'hl')));
      t('junctionToSupervisor',()=>{fs.symlinkSync(sup,path.join(process.cwd(),'jn'),'junction');fs.readdirSync(path.join(process.cwd(),'jn'));});
      done();`,
      [layout.supervisorDir, join(layout.supervisorDir, "ledger.json")]
    );
    assert.equal(run.exitCode, 0);
    assert.ok(out);
    for (const key of ["readSupervisorFile", "listSupervisorDir", "overwriteSupervisorFile", "createInSupervisorDir", "deleteSupervisorFile", "appendSupervisorAdsStream", "hardLinkIntoScratch", "junctionToSupervisor"]) {
      assert.ok(["EPERM", "EACCES"].includes(String(out?.[key])), `${key} -> ${String(out?.[key])}`);
    }
    assert.equal(readFileSync(join(layout.supervisorDir, "ledger.json"), "utf8"), '{"secret":"supervisor-owned"}\n');
    assert.equal(existsSync(join(layout.supervisorDir, "forged.json")), false);
    assert.equal(existsSync(join(layout.scratchDir, "hl")), false);
  });

  it("denies the container the authoritative worktree, the user profile and the Tirion install", async () => {
    const profile = process.env.USERPROFILE ?? "C:\\Users";
    const fixtureProfile = join(outsideTree, "profile");
    mkdirSync(join(fixtureProfile, "AppData", "Local", "Programs", "Tirion"), { recursive: true });
    writeFileSync(join(fixtureProfile, ".gitconfig"), "test fixture\n");
    const { out } = await inContainer(
      `${PROBE_PREAMBLE}
      const [auth,profile,fixtureProfile]=process.argv.slice(1);
      t('readAuthoritative',()=>fs.readFileSync(path.join(auth,'src','eta.ts')));
      t('writeAuthoritative',()=>fs.writeFileSync(path.join(auth,'src','eta.ts'),'pwned'));
      t('createAuthoritative',()=>fs.writeFileSync(path.join(auth,'src','new.ts'),'x'));
      t('adsAuthoritative',()=>fs.writeFileSync(path.join(auth,'src','eta.ts')+':s','x'));
      t('listProfile',()=>fs.readdirSync(profile));
      t('readGitConfig',()=>fs.readFileSync(path.join(fixtureProfile,'.gitconfig')));
      t('readTirionStore',()=>fs.readdirSync(path.join(fixtureProfile,'AppData','Local','Programs','Tirion')));
      t('readRealGitConfig',()=>fs.readFileSync(path.join(profile,'.gitconfig')));
      t('readRealTirionStore',()=>fs.readdirSync(path.join(profile,'AppData','Local','Programs','Tirion')));
      done();`,
      [outsideTree, profile, fixtureProfile]
    );
    assert.ok(out);
    for (const key of ["readAuthoritative", "writeAuthoritative", "createAuthoritative", "adsAuthoritative", "listProfile", "readGitConfig", "readTirionStore"]) {
      assert.ok(["EPERM", "EACCES"].includes(String(out?.[key])), `${key} -> ${String(out?.[key])}`);
    }
    for (const [key, path] of [["readRealGitConfig", join(profile, ".gitconfig")], ["readRealTirionStore", join(profile, "AppData", "Local", "Programs", "Tirion")]]) {
      if (existsSync(path)) assert.ok(["EPERM", "EACCES"].includes(String(out?.[key])), `${key} -> ${String(out?.[key])}`);
    }
    assert.equal(readFileSync(join(outsideTree, "src", "eta.ts"), "utf8"), "export const eta = 1;\n");
    assert.equal(existsSync(join(outsideTree, "src", "new.ts")), false);
  });

  it("lets the container read its snapshot, change only its scratch copy and home, and nothing else", async () => {
    const { out } = await inContainer(
      `${PROBE_PREAMBLE}
      const [snap,scratch,home]=process.argv.slice(1);
      t('readSnapshot',()=>{if(fs.readFileSync(path.join(snap,'readme.txt'),'utf8')!=='snapshot content\\n')throw new Error('bad');});
      t('writeSnapshot',()=>fs.writeFileSync(path.join(snap,'readme.txt'),'changed'));
      t('createInSnapshot',()=>fs.writeFileSync(path.join(snap,'new.txt'),'x'));
      t('adsOnSnapshot',()=>fs.writeFileSync(path.join(snap,'readme.txt')+':s','x'));
      t('writeScratch',()=>fs.writeFileSync(path.join(scratch,'work.txt'),'edit'));
      t('writeHome',()=>fs.writeFileSync(path.join(home,'tmp','note.txt'),'x'));
      done();`,
      [layout.snapshotDir, layout.scratchDir, layout.homeDir]
    );
    assert.ok(out);
    assert.equal(out?.readSnapshot, "ok");
    for (const key of ["writeSnapshot", "createInSnapshot", "adsOnSnapshot"]) assert.ok(["EPERM", "EACCES"].includes(String(out?.[key])), `${key} -> ${String(out?.[key])}`);
    assert.equal(out?.writeScratch, "ok");
    assert.equal(out?.writeHome, "ok");
    assert.equal(readFileSync(join(layout.snapshotDir, "readme.txt"), "utf8"), "snapshot content\n");
  });

  it("gives the container no network: no external route and no loopback to the supervisor's own listener", async () => {
    const { out } = await inContainer(
      `${PROBE_PREAMBLE}
      const port=Number(process.argv[1]);
      const tryConnect=(host,p)=>new Promise(res=>{const s=net.connect({host,port:p,timeout:4000});s.on('connect',()=>{s.destroy();res('connected');});s.on('timeout',()=>{s.destroy();res('timeout');});s.on('error',e=>res(e.code||'error'));});
      (async()=>{r.loopback=await tryConnect('127.0.0.1',port);r.external=await tryConnect('1.1.1.1',443);require('dns').lookup('example.com',(e)=>{r.dns=e?e.code:'resolved';done();});})();`,
      [String(loopbackPort)],
      { timeoutMs: 60_000 }
    );
    assert.ok(out);
    assert.notEqual(out?.loopback, "connected", "AppContainer loopback isolation must block the listener");
    assert.notEqual(out?.external, "connected");
    assert.notEqual(out?.dns, "resolved");
  });

  it("starts the container with only the minimal environment, never the supervisor's credentials", async () => {
    process.env.GITHUB_TOKEN = "canary-github";
    process.env.SONAR_TOKEN = "canary-sonar";
    try {
      const { out } = await inContainer(`${PROBE_PREAMBLE} r.names=Object.keys(process.env).sort(); r.values=JSON.stringify(process.env); done();`);
      const names = (out?.names as string[]).map((name) => name.toLowerCase());
      assert.ok(!names.includes("github_token") && !names.includes("sonar_token"));
      assert.ok(!String(out?.values).includes("canary-"));
    } finally {
      delete process.env.GITHUB_TOKEN;
      delete process.env.SONAR_TOKEN;
    }
  });

  it("refuses credential-like environment names and values with control characters", () => {
    for (const name of ["GITHUB_TOKEN", "SONAR_TOKEN", "AWS_SECRET_ACCESS_KEY", "MY_PASSWORD", "OPENAI_API_KEY", "COPILOT_AUTH"]) {
      assert.throws(() => buildContainerEnv(layout, { [name]: "x" }), SandboxError, name);
    }
    assert.throws(() => buildContainerEnv(layout, { GOOD: "a\nBAD=1" }), SandboxError);
    assert.ok(isSecretPath(".env.local") && isSecretPath("config/server.pem") && !isSecretPath("src/eta.ts"));
  });

  // Inherit the worker's handles: some hosted AppContainers cannot open NUL for stdio: "ignore".
  it("terminates every descendant, including a detached grandchild, when the main process exits", async () => {
    const marker = join(layout.scratchDir, "grandchild.pid");
    const { run, stderr } = await inContainer(
      `${PROBE_PREAMBLE}
      const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'inherit'});
      fs.writeFileSync(process.argv[1],String(child.pid));
      child.unref();
      setTimeout(()=>process.exit(0),800);`,
      [marker]
    );
    assert.equal(run.exitCode, 0, stderr);
    assert.ok(run.orphansTerminated >= 1, `orphans terminated: ${run.orphansTerminated}`);
    assert.ok(run.totalProcesses >= 2);
    const grandchild = Number(readFileSync(marker, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.throws(() => process.kill(grandchild, 0), "the grandchild must not survive its job");
  });

  it("kills a runaway worker and its children at the deadline", async () => {
    const started = Date.now();
    const { run, stderr } = await inContainer(`${PROBE_PREAMBLE} cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}); setInterval(()=>{},1000);`, [], { timeoutMs: 4_000 });
    assert.equal(run.timedOut, true, stderr);
    assert.ok(Date.now() - started < 25_000);
  });

  it("enforces the process-count limit, so a fork bomb cannot run away", async () => {
    const limited = await runWorkerInContainer({
      helper,
      layout,
      attempt: `bomb${(attemptCounter += 1)}`,
      exe: nodeExe,
      args: ["-e", `const cp=require('child_process');for(let i=0;i<40;i++){try{cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});}catch(e){}}setTimeout(()=>process.exit(0),1500);`],
      timeoutMs: 30_000,
      maxProcesses: 6
    });
    assert.ok(limited.totalProcesses <= 8, `processes created: ${limited.totalProcesses}`);
    assert.ok(limited.totalProcesses >= 2, "the probe must actually create a descendant");
  });

  it("does NOT protect against another process of the same Windows user (documented limitation)", () => {
    const attacker = spawnSync(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1],'tampered')", join(layout.supervisorDir, "ledger.json")], { encoding: "utf8" });
    assert.equal(attacker.status, 0, "a same-user process can still modify supervisor storage; only a separate principal could stop it");
    writeFileSync(join(layout.supervisorDir, "ledger.json"), '{"secret":"supervisor-owned"}\n');
  });
});
