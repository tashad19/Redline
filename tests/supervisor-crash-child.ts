// Child process for the pipeline tests: runs one brokered repair and kills itself (SIGKILL) shortly after the worker starts.
import { join } from "node:path";
import { authorizeScope } from "../src/repair/policy.ts";
import { addRuntimeFile, prepareWorkerLayout } from "../src/repair/sandbox.ts";
import { runBrokeredRepair } from "../src/repair/supervisor.ts";
import { ensureNativeHelper } from "../src/repair/winnative.ts";

type Spec = { base: string; repairId: string; worktree: string; planDigest: string; script: string; killAfterMs: number; timeoutMs: number };
const spec = JSON.parse(process.argv[2] as string) as Spec;
const helper = ensureNativeHelper();
const layout = prepareWorkerLayout(helper, { base: spec.base, repairId: spec.repairId });
const nodeExe = addRuntimeFile(layout, process.execPath, "node.exe");
await runBrokeredRepair({
  helper,
  layout,
  worktree: spec.worktree,
  repairId: spec.repairId,
  planDigest: spec.planDigest,
  scope: authorizeScope(["src/eta.js"]),
  journalPath: join(layout.supervisorDir, "broker.journal.json"),
  worker: { exe: nodeExe, args: ["-e", spec.script], timeoutMs: spec.timeoutMs },
  // Die abruptly (no cleanup) a moment after the launch intent is durable, while the worker is running.
  hooks: { at: (point) => { if (point === "after_launch_intent") setTimeout(() => process.kill(process.pid, "SIGKILL"), spec.killAfterMs); } }
});
