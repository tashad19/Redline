import { join } from "node:path";
import { canonicalJson, sha256Hex } from "../repair/util.ts";
import { array, clean, entries, githubUrl, number, object, readJson, readJsonLines, string, timestamp, type RecordValue } from "./input.ts";
import type { DigestIncident, DigestSection, DigestTimelineEvent } from "./types.ts";

export type IncidentEvidence = {
  view: DigestIncident;
  timeline: DigestTimelineEvent[];
  recovery: string[];
  attention: string[];
  detected: boolean;
  investigated: boolean;
  verified: boolean;
  escalated: boolean;
  unresolved: boolean;
  attempts: number;
  validated: number;
  rejected: number;
  pending: number;
};

const shown = (value: unknown): string => string(value) ?? "Unavailable";
const label = (value: unknown): string => shown(value).replace(/_/g, " ");
const exitCode = (value: unknown): number | string => typeof value === "number" && Number.isSafeInteger(value) ? value : "unavailable";
const strings = (value: unknown): string[] => array(value).map((item) => string(item)).filter((item): item is string => item !== null);
const section = (heading: string, lines: string[]): DigestSection => ({ heading, lines });
const content = (nodes: RecordValue, name: string): RecordValue => {
  const node = object(nodes[name]);
  return node.ok === false ? {} : object(node.content);
};

function provenance(failure: RecordValue, input: RecordValue, logs: RecordValue[], name: string, report: RecordValue): DigestIncident["source"] {
  const source = object(failure.source);
  const inputSource = object(input.source);
  const started = logs.find((event) => event.event === "process.started");
  const loggedSource = object(started?.source);
  const investigator = object(started?.investigator);
  const markdown = typeof report.markdown === "string" ? report.markdown : "";
  if (source.kind === "fixture" || inputSource.kind === "fixture" || loggedSource.kind === "fixture" || investigator.kind === "scripted" || /sample-fixture \(fictional/i.test(markdown) || /^(?:test|fixture)-/i.test(name)) return "fixture";
  if (source.kind === "github-api" && typeof source.apiUrl === "string") {
    try { if (new URL(source.apiUrl).origin === "https://api.github.com") return "real"; } catch { /* unknown source */ }
  }
  return "unknown";
}

function sonarLines(sonar: RecordValue, proposalSonar: RecordValue): string[] {
  if (Object.keys(sonar).length === 0) {
    if (Object.keys(proposalSonar).length === 0) return ["Sonar evidence unavailable."];
    return [`Recorded scope: ${label(proposalSonar.analysisKind)}.`, `Status: ${label(proposalSonar.status)}.`, shown(proposalSonar.statement), "A repair-specific Sonar quality gate is not established by this record."];
  }
  const analysis = object(sonar.analysis);
  const subject = object(sonar.subject);
  const gate = object(sonar.qualityGate);
  const gateData = object(gate.data);
  const scope = string(analysis.scope);
  // Compare the actual structured commit IDs; the upstream match label can refer to a newer PR head.
  const failingSha = typeof subject.commitSha === "string" && /^[a-f0-9]{7,64}$/i.test(subject.commitSha) ? subject.commitSha.toLowerCase() : null;
  const analyzedSha = typeof analysis.commitSha === "string" && /^[a-f0-9]{7,64}$/i.test(analysis.commitSha) ? analysis.commitSha.toLowerCase() : null;
  const actualMatch = failingSha !== null && analyzedSha !== null ? (failingSha === analyzedSha ? "exact" : "different") : "unknown";
  const gateStatus = gate.state === "available" && ["OK", "WARN", "ERROR", "NONE"].includes(String(gateData.status)) ? String(gateData.status) : "unavailable";
  const lines = [`Status: ${label(sonar.status)}; analysis scope: ${scope === null ? "unavailable" : scope.replace(/_/g, " ")}.`, `Analysis commit match to failing commit: ${actualMatch}; quality gate: ${gateStatus}.`];
  if (scope === "baseline_main") lines.push("Main-branch baseline only: this is not PR-specific validation or validation of a repair.");
  else if (scope !== null && actualMatch !== "exact") lines.push("The analysis is not confirmed to match the failing commit.");
  if (string(analysis.note)) lines.push(shown(analysis.note));
  if (string(sonar.reason)) lines.push(shown(sonar.reason));
  lines.push("No repaired-code quality gate is established by the investigation report.");
  return lines;
}

function isValidated(proposal: RecordValue): boolean {
  const repair = object(proposal.repair);
  const worker = object(repair.worker);
  const validation = object(repair.validation);
  const guard = object(worker.guard);
  const tests = object(proposal.tests);
  const checks = array(tests.after).map(object);
  return proposal.readiness === "ready_for_review" && worker.launched === true && worker.successful === true &&
    worker.exitCode === 0 && worker.outcomeStatus === "completed" && worker.timedOut === false && Array.isArray(worker.evidenceProblems) && worker.evidenceProblems.length === 0 &&
    guard.guarded === true && Array.isArray(guard.problems) && guard.problems.length === 0 &&
    typeof worker.stderrTail === "string" && !/(?:assertion failed|hook[^\n]*(?:exited|error|failed)|\bfatal\b)/i.test(worker.stderrTail) &&
    repair.status === "changes_captured" && validation.status === "passed" && Array.isArray(validation.incomplete) && validation.incomplete.length === 0 &&
    array(repair.changedFiles).length > 0 && checks.every((check) => check.status === "passed" && check.exitCode === 0) &&
    ["lint", "typecheck", "test"].every((name) => checks.some((check) => check.name === name && check.status === "passed" && check.exitCode === 0));
}

function decisionFor(dir: string, proposal: RecordValue, warnings: string[]): { state: string; note: string | null; at: string | null } {
  const decision = readJson(join(dir, "decision.json"), warnings);
  if (decision === null) return { state: "not recorded", note: null, at: null };
  if (decision.decision !== "approved" && decision.decision !== "rejected") return { state: "unavailable: malformed decision", note: null, at: null };
  const bound = typeof decision.proposalSha256 === "string" && decision.proposalSha256 === sha256Hex(canonicalJson(proposal)) &&
    decision.runId === proposal.runId && decision.repairId === proposal.repairId && decision.planDigest === proposal.planDigest;
  if (!bound) return { state: `${decision.decision} recorded, but proposal binding is unverified`, note: null, at: timestamp(decision.decidedAt) };
  return { state: decision.decision, note: string(decision.note), at: timestamp(decision.decidedAt) };
}

function attemptDetails(runDir: string, runName: string, warnings: string[], source: DigestIncident["source"], repairEntries: ReturnType<typeof entries>): {
  sections: DigestSection[]; timeline: DigestTimelineEvent[]; attention: string[]; attempts: number; validated: number; rejected: number; pending: number; latest: string | null; latestProposal: RecordValue;
} {
  const root = join(runDir, "repair", "attempts");
  const dirs = repairEntries.some((entry) => entry.name === "attempts" && entry.directory) ? entries(root, warnings).filter((entry) => entry.directory) : [];
  const sections: DigestSection[] = [];
  const timeline: DigestTimelineEvent[] = [];
  const attention: string[] = [];
  let validated = 0, rejected = 0, pending = 0;
  let latest: string | null = null;
  let latestProposal: RecordValue = {};
  for (const dir of dirs) {
    const path = join(root, dir.name);
    const attemptName = clean(dir.name, 120);
    const proposal = readJson(join(path, "proposal.json"), warnings, true);
    if (proposal === null || proposal.format !== "redline-repair-proposal" || proposal.version !== 1 || (typeof proposal.runId === "string" && proposal.runId !== runName)) {
      sections.push(section(`Repair attempt ${attemptName}`, ["Proposal unavailable, incomplete, unrecognized, or mismatched; outcome unknown."]));
      attention.push(`${runName}: repair attempt ${attemptName} needs inspection; its outcome is unavailable.`);
      latest = "Repair outcome unavailable";
      continue;
    }
    latestProposal = proposal;
    const repair = object(proposal.repair), worker = object(repair.worker), tests = object(proposal.tests), validation = object(repair.validation);
    const decision = decisionFor(path, proposal, warnings);
    const isValid = isValidated(proposal);
    if (isValid) validated++;
    if (decision.state === "rejected") rejected++;
    if (isValid && proposal.readiness === "ready_for_review" && decision.state === "not recorded") pending++;
    const changed = array(repair.changedFiles).map(object).map((file) => string(file.path)).filter((item): item is string => item !== null);
    const lines = [
      `Recorded repair status: ${label(repair.status)}; readiness: ${label(proposal.readiness)}.`,
      `Tirion launched: ${worker.launched === true ? "yes" : worker.launched === false ? "no" : "unavailable"}; outcome: ${label(worker.outcomeStatus)}; exit code: ${exitCode(worker.exitCode)}; worker success evidence: ${worker.successful === true ? "recorded successful" : worker.successful === false ? "not successful" : "unavailable"}.`,
      `Guard coverage: ${object(worker.guard).guarded === true ? "recorded as complete" : object(worker.guard).guarded === false ? "incomplete" : "unavailable"}.`,
      ...(typeof worker.stderrTail === "string" && /(?:assertion failed|hook[^\n]*(?:exited|error|failed)|\bfatal\b)/i.test(worker.stderrTail) ? ["Worker stderr recorded a hook error or fatal warning; raw output is omitted for privacy."] : []),
      `Changed files: ${changed.length ? changed.join(", ") : Array.isArray(repair.changedFiles) ? "none recorded" : "unavailable"}.`,
      `Scope validation: ${label(validation.status)}; local validated repair: ${isValid ? "yes (recorded evidence; not merged)" : "not established"}.`,
      `Human decision: ${decision.state}${decision.note ? ` — ${decision.note}` : ""}. A decision alone does not mean changes were applied or merged.`,
      ...strings(repair.reasons).map((reason) => `Reason: ${reason}`),
      ...strings(worker.evidenceProblems).map((reason) => `Worker evidence: ${reason}`),
      ...strings(object(proposal.risk).escalation).map((reason) => `Escalation: ${reason}`)
    ];
    for (const [phase, checks] of [["Before", tests.before], ["After", tests.after]] as const) {
      const entries = array(checks).map(object);
      if (!entries.length) lines.push(`${phase} repair checks: unavailable or not run.`);
      for (const check of entries) lines.push(`${phase} repair ${shown(check.name)}: ${label(check.status)}; exit code ${exitCode(check.exitCode)}.`);
      if (phase === "After") for (const name of ["lint", "typecheck", "test", "build"]) {
        if (!entries.some((check) => check.name === name)) lines.push(`After repair ${name}: not recorded.`);
      }
    }
    sections.push(section(`Repair attempt ${attemptName}`, lines));
    const at = timestamp(proposal.generatedAt);
    timeline.push({ timestamp: at, title: "Repair proposal recorded", detail: `${runName}; attempt ${attemptName}; ${label(proposal.readiness)}; ${label(repair.status)}.`, source, tone: isValid ? "good" : "warn" });
    if (decision.at) timeline.push({ timestamp: decision.at, title: "Human decision recorded", detail: `${runName}; attempt ${attemptName}; ${decision.state}.`, source, tone: decision.state === "rejected" ? "bad" : "neutral" });
    if (decision.state === "rejected" || proposal.readiness === "needs_attention" || (worker.launched === true && worker.successful !== true) || (proposal.readiness === "ready_for_review" && !isValid)) attention.push(`${runName}: attempt ${attemptName} — ${decision.state === "rejected" ? "rejected" : shown(repair.status)}; inspect recorded reasons and worker evidence${proposal.readiness === "ready_for_review" && !isValid ? "; readiness is not independently established" : ""}.`);
    if (isValid && decision.state === "not recorded") attention.push(`${runName}: attempt ${attemptName} awaits human review; no merge is implied.`);
    latest = decision.state === "rejected" ? "Repair rejected" : decision.state === "approved" ? (isValid ? "Human approval recorded" : "Approval recorded; repair evidence incomplete") : isValid ? "Repair ready for review" : proposal.readiness === "ready_for_review" ? "Repair evidence incomplete or conflicting" : `Repair ${label(proposal.readiness)}`;
  }
  return { sections, timeline, attention, attempts: dirs.length, validated, rejected, pending, latest, latestProposal };
}

/** Read one run directory without rendering its retained CI log, diff, worker output, or Markdown. */
export function loadIncident(runDir: string, name: string, warnings: string[]): IncidentEvidence {
  const runName = clean(name, 180) || "Unavailable run ID";
  const availableFiles = new Set(entries(runDir, warnings).filter((entry) => entry.file).map((entry) => entry.name));
  const logs = readJsonLines(join(runDir, "execution.log.jsonl"), warnings, true);
  const checkpoints = readJsonLines(join(runDir, "checkpoints.jsonl"), warnings, true);
  const saved = readJson(join(runDir, "checkpoint.json"), warnings, true);
  const checkpoint = object(saved?.checkpoint);
  const state = object(checkpoint.state), nodes = object(state.nodes);
  const input = object(state.input);
  const reportFile = readJson(join(runDir, "morning-report.json"), warnings, true);
  const checkpointReport = content(nodes, "write_morning_report");
  const report = reportFile ?? (Object.keys(checkpointReport).length ? checkpointReport : {});
  if (reportFile === null && Object.keys(checkpointReport).length) warnings.push(`${runName}: using the checkpoint's report snapshot because the report file is unavailable.`);
  const failure = content(nodes, "load_failure");
  const source = provenance(failure, input, logs, name, report);
  const warningCount = warnings.length;
  const repairEntries = entries(join(runDir, "repair"), warnings);
  const repairDirectoryTrusted = warnings.length === warningCount;
  const attempts = attemptDetails(runDir, name, warnings, source, repairEntries);
  const proposal = attempts.latestProposal;
  const proposalCi = object(proposal.ci), proposalDiagnosis = object(proposal.diagnosis), proposalPlan = object(proposal.plan);
  const investigation = Object.keys(content(nodes, "investigate_failure")).length ? content(nodes, "investigate_failure") : proposalDiagnosis;
  const plan = Object.keys(content(nodes, "plan_repair")).length ? content(nodes, "plan_repair") : proposalPlan;
  const verification = content(nodes, "verify_plan");
  const localization = Object.keys(object(report.localization)).length ? object(report.localization) : content(nodes, "localize_failure");
  const sonar = Object.keys(object(report.sonar)).length ? object(report.sonar) : content(nodes, "gather_sonar_intelligence");
  const workflow = object(failure.workflow), job = object(failure.failedJob);
  const pull = Object.keys(object(failure.pullRequest)).length ? object(failure.pullRequest) : object(proposalCi.pullRequest);
  const sourceRun = object(input.source);
  const ingested = logs.find((event) => event.event === "github.ingested");
  const workflowId = number(workflow.runId) ?? number(proposalCi.runId) ?? number(sourceRun.runId) ?? number(ingested?.runId);
  const prNumber = number(pull.number) ?? number(ingested?.pullRequest);
  const jobId = number(job.id) ?? number(ingested?.jobId);
  const repository = string(failure.repository) ?? string(proposalCi.repository) ?? string(sourceRun.repository);
  const reportedOutcome = string(report.outcome);
  const verificationConflict = reportedOutcome === "fix_plan_verified" && ((verification.status !== undefined && verification.status !== "passed") || (verification.mode !== undefined && verification.mode !== "plan-dry-run"));
  const verified = !verificationConflict && (reportedOutcome === "fix_plan_verified" || (verification.mode === "plan-dry-run" && verification.status === "passed" && plan.action === "attempt_fix"));
  const escalated = reportedOutcome === "escalated" || plan.action === "escalate";
  const investigated = number(object(report.counts).failuresInvestigated) !== null && (number(object(report.counts).failuresInvestigated) ?? 0) > 0 || Object.keys(investigation).length > 0;
  const finished = checkpoint.phase === "finished" || logs.some((event) => event.event === "process.finished" && event.status === "succeeded");
  let status = escalated ? "Escalated" : verificationConflict ? "Conflicting plan evidence" : reportedOutcome === "verification_failed" ? "Plan verification failed" : verified ? "Verified plan" : reportedOutcome === "no_code_change" ? "Investigated — no code change" : finished ? "Outcome unavailable" : "Incomplete or outcome unavailable";
  if (attempts.latest !== null) status = escalated ? `Escalated; ${attempts.latest}` : attempts.latest;
  const confidence = typeof investigation.confidence === "number" && investigation.confidence >= 0 && investigation.confidence <= 1 ? `${Math.round(investigation.confidence * 100)}%` : "Unavailable";
  const evidence = array(investigation.evidence).map(object).slice(0, 12).map((item) => `Line ${number(item.line) ?? "?"}: ${shown(item.text)}`);
  const candidates = array(localization.candidates).map(object).map((candidate) => `${shown(candidate.path)} (${candidate.confirmed === true ? "confirmed" : "unconfirmed"})`);
  const changed = strings(failure.changedFiles);
  const expectedFiles = strings(plan.expectedFiles);
  const investigationLines = [
    `Recorded outcome: ${reportedOutcome === null ? "unavailable" : label(reportedOutcome)}.`,
    `Report headline: ${shown(report.headline)}.`,
    `Category: ${label(investigation.category)}; confidence: ${confidence}.`,
    `Root cause (investigator assessment, not proven): ${shown(investigation.rootCause)}.`,
    ...(evidence.length ? ["Cited evidence (retained log lines):", ...evidence] : ["Cited evidence unavailable."])
  ];
  const localizationLines = [
    `Localization: ${label(localization.status)}${string(localization.reason) ? ` — ${shown(localization.reason)}` : ""}.`,
    candidates.length ? `Related files: ${candidates.join(", ")}.` : "Related source files not established.",
    changed.length ? `Changed files in failure input: ${changed.join(", ")}.` : "Changed file evidence unavailable or none recorded."
  ];
  const planLines = [
    `Action: ${label(plan.action)}; risk: ${label(plan.risk)}; policy rule: ${label(plan.policyRule ?? plan.rule)}.`,
    `Plan: ${shown(plan.summary)}.`,
    expectedFiles.length ? `Expected scope: ${expectedFiles.join(", ")}.` : "Expected scope unavailable or empty.",
    `Verification: ${label(verification.status)} (${label(verification.mode)}).`,
    "A verified plan is a dry run, not a repair or passing code checks."
  ];
  const attention = [...attempts.attention];
  let pending = attempts.pending;
  const handoff = object(report.repairHandoff);
  const authorizationAbsent = repairDirectoryTrusted && !repairEntries.some((entry) => entry.name === "authorization.json");
  if (repairEntries.some((entry) => entry.name === "authorization.json" && entry.file)) readJson(join(runDir, "repair", "authorization.json"), warnings);
  if (escalated) attention.push(`${runName}: escalated — ${string(plan.safetyRationale) ?? string(plan.summary) ?? string(report.headline) ?? "human review is required; the reason is unavailable"}.`);
  if (reportedOutcome === "verification_failed" || verificationConflict) attention.push(`${runName}: plan verification failed or conflicts with the report; review recorded checks before proceeding.`);
  if (reportFile === null) attention.push(`${runName}: the morning report is missing or malformed; review the checkpoint and execution log.`);
  if (verified && attempts.attempts === 0) {
    if (handoff.eligible === true && authorizationAbsent) { pending++; attention.push(`${runName}: a plan is verified and no authorization artifact or repair attempt is recorded; review the handoff.`); }
    else attention.push(`${runName}: a plan is verified, but no repair attempt is recorded; authorization status is not independently established, so inspect the handoff before proceeding.`);
  }
  if (Array.isArray(handoff.blockedReasons) && handoff.blockedReasons.length) attention.push(`${runName}: handoff blocked — ${strings(handoff.blockedReasons).join("; ")}.`);
  const unresolved = reportFile === null || reportedOutcome === null || reportedOutcome === "verification_failed" || verificationConflict || escalated || attempts.attention.length > 0 || (verified && attempts.attempts === 0);
  const timeline = [...attempts.timeline];
  const activeResumes = new Set<number>();
  let resumptions = 0, recovered = 0, simulations = 0;
  for (const event of logs) {
    const at = timestamp(event.ts), eventName = string(event.event);
    const pid = number(event.pid);
    if (eventName === "process.started") {
      const resumed = event.mode === "resumed";
      if (pid !== null) activeResumes.delete(pid);
      if (resumed) { resumptions++; if (pid !== null) activeResumes.add(pid); }
      timeline.push({ timestamp: at, title: resumed ? "Execution resumed" : "Execution started", detail: `${runName}; mode ${label(event.mode)}${pid === null ? "" : `; process ${pid}`}.`, source, tone: resumed ? "warn" : "neutral" });
    } else if (eventName === "process.finished") {
      if (pid !== null && activeResumes.has(pid)) {
        if (event.status === "succeeded" && event.mode === "resumed") recovered++;
        activeResumes.delete(pid);
      }
      timeline.push({ timestamp: at, title: "Execution finished", detail: `${runName}; ${label(event.status)}; mode ${label(event.mode)}${pid === null ? "" : `; process ${pid}`}.`, source, tone: event.status === "succeeded" ? "good" : "bad" });
    } else if (eventName === "stage.failed" || eventName === "process.error") {
      if (eventName === "process.error" && pid !== null) activeResumes.delete(pid);
      const code = string(event.code);
      timeline.push({ timestamp: at, title: eventName === "stage.failed" ? "Stage failed" : "Process error", detail: `${runName}; ${label(event.stage)}${code ? `; ${code}` : ""}${string(event.message) ? `; ${shown(event.message)}` : ""}.`, source, tone: "bad" });
    } else if (eventName === "interrupt.kill" || eventName === "interrupt.hang") {
      simulations++;
      timeline.push({ timestamp: at, title: "Simulated interruption", detail: `${runName}; ${label(eventName)}; stage ${label(event.stage)}.`, source: "fixture", tone: "warn" });
    }
  }
  for (const record of checkpoints) timeline.push({ timestamp: timestamp(record.ts), title: "Checkpoint saved", detail: `${runName}; phase ${label(record.phase)}; superstep ${number(record.superstep) ?? "unavailable"}.`, source, tone: record.phase === "failed" ? "bad" : "neutral" });
  const checkpointSummary = availableFiles.has("checkpoints.jsonl") ? `${checkpoints.length} checkpoint record(s)` : "checkpoint history unavailable";
  const processSummary = availableFiles.has("execution.log.jsonl") ? `${resumptions} resumed process(es), ${recovered} resumed process(es) with a recorded successful finish` : "process/resumption history unavailable";
  const recovery = [`${runName}: ${checkpointSummary}, ${processSummary}${simulations ? `, ${simulations} simulated interruption(s)` : ""}; source ${source}.`];
  if (resumptions > recovered) recovery.push(`${runName}: a resumed process has no matching successful finish in the available log; its outcome is not established.`);
  if (simulations || source === "fixture") recovery.push(`${runName}: fixture or simulated activity is not evidence of unattended production reliability.`);
  return {
    view: {
      id: runName, source, status, tone: escalated || reportedOutcome === "verification_failed" ? "bad" : unresolved ? "warn" : "good",
      repository, prNumber, prUrl: githubUrl(pull.url), workflowRunId: workflowId, workflowUrl: githubUrl(workflow.runUrl ?? proposalCi.runUrl),
      job: string(job.name) ?? string(proposalCi.job), jobId, failedStep: string(job.failedStep) ?? string(proposalCi.failedStep),
      sections: [section("Investigation", investigationLines), section("Localization", localizationLines), section("SonarQube", sonarLines(sonar, object(proposal.sonar))), section("Repair plan", planLines), ...attempts.sections]
    },
    timeline, recovery, attention, detected: workflowId !== null || Object.keys(failure).length > 0 || Object.keys(proposalCi).length > 0 || investigated, investigated, verified, escalated, unresolved,
    attempts: attempts.attempts, validated: attempts.validated, rejected: attempts.rejected, pending
  };
}
