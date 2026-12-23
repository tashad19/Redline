import { existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { runDirectRepair } from "./direct-run.ts";
import { readVerifiedRepairHandoff, repairHandoffPath } from "./handoff.ts";
import { latestProposalPath, readProposal, recordDecision, startReviewServer, writeProposalArtifacts } from "./review.ts";

export class RepairUsageError extends Error {}

type Values = Record<string, string | boolean | undefined>;

function findOnPath(names: readonly string[]): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (dir !== "" && existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function defaultUserSettingsPath(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.TIRION_HOME) return join(env.TIRION_HOME, "config", "user-settings.toml");
  if (env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "Tirion", "config", "user-settings.toml");
  return null;
}

/** `--run-repair`, `--review-repair` and `--decide-repair`. Returns an exit code; the caller has validated the run directory. */
export async function runRepairCommand(values: Values, runDir: string, projectRoot: string, exit: { ok: number; workflowFailed: number }): Promise<number> {
  const runId = values["run-id"] as string;
  const log = (message: string): void => console.log(`[repair] ${message}`);

  if (values["decide-repair"] !== undefined) {
    const decision = values["decide-repair"];
    if (decision !== "approved" && decision !== "rejected") throw new RepairUsageError("--decide-repair must be approved or rejected");
    const path = latestProposalPath(runDir);
    const { record } = recordDecision(path, decision, typeof values.note === "string" ? values.note : "");
    console.log(`decision:  ${record?.decision} at ${record?.decidedAt}`);
    console.log("applied:   nothing was applied, committed, pushed or merged");
    return exit.ok;
  }

  if (values["review-repair"] === true) {
    const path = latestProposalPath(runDir);
    readProposal(path);
    const port = values.port === undefined ? undefined : Number(values.port);
    if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new RepairUsageError("--port must be 0-65535");
    const server = await startReviewServer({ proposalPath: path, ...(port === undefined ? {} : { port }) });
    console.log(`review page: ${server.url}`);
    console.log("Loopback only. Open it in your browser; press Ctrl+C to stop. Approving records a decision only.");
    await new Promise<void>((done) => process.once("SIGINT", () => done()));
    await server.close();
    return exit.ok;
  }

  // --run-repair
  const handoff = readVerifiedRepairHandoff(repairHandoffPath(runDir));
  const repoName = handoff.failure.repository.split("/")[1] as string;
  const repoPath = resolve(typeof values["repo-path"] === "string" ? values["repo-path"] : join(projectRoot, "..", repoName));
  if (!existsSync(join(repoPath, ".git"))) throw new RepairUsageError(`no git repository at ${repoPath}; pass --repo-path <local clone of ${handoff.failure.repository}>`);
  const tirionPath = typeof values["tirion-path"] === "string" ? values["tirion-path"] : (process.env.REDLINE_TIRION_PATH ?? findOnPath(process.platform === "win32" ? ["tirion.exe"] : ["tirion"]));
  if (tirionPath === null || !existsSync(tirionPath)) throw new RepairUsageError("the Tirion executable was not found; pass --tirion-path <file> or set REDLINE_TIRION_PATH");
  const userSettingsPath = typeof values["tirion-user-settings"] === "string" ? values["tirion-user-settings"] : defaultUserSettingsPath();
  if (userSettingsPath === null || !existsSync(userSettingsPath)) throw new RepairUsageError("Tirion's user settings file was not found; pass --tirion-user-settings <file>");
  const deadlineSeconds = values["repair-deadline-seconds"] === undefined ? undefined : Number(values["repair-deadline-seconds"]);
  if (deadlineSeconds !== undefined && (!Number.isInteger(deadlineSeconds) || deadlineSeconds < 30 || deadlineSeconds > 3600)) throw new RepairUsageError("--repair-deadline-seconds must be 30-3600");

  log(`run ${runId}: plan ${handoff.planDigest.slice(0, 12)}, repository ${repoPath}`);
  const result = await runDirectRepair({ runDir, runId, repoPath, tirionPath, userSettingsPath, log, ...(deadlineSeconds === undefined ? {} : { deadlineSeconds }) });
  const files = writeProposalArtifacts(result.proposalPath);
  const proposal = result.proposal;
  console.log(`readiness:     ${proposal.readiness}`);
  console.log(`repair status: ${proposal.repair.status}`);
  console.log(`headline:      ${proposal.headline}`);
  console.log(`tests:         ${proposal.tests.summary}`);
  console.log(`proposal:      ${result.proposalPath}`);
  console.log(`report (html): ${files.html}`);
  console.log(`report (md):   ${files.markdown}`);
  console.log(`review/approve: npm.cmd run spike -- --review-repair --run-id ${runId}`);
  console.log("nothing was applied, committed, pushed or merged");
  return proposal.readiness === "ready_for_review" ? exit.ok : exit.workflowFailed;
}
