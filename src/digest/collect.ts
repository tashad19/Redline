import { join } from "node:path";
import { canonicalJson, compareCodeUnits } from "../repair/util.ts";
import { array, clean, entries, number, object, readJson, readJsonLines, string, timestamp, type RecordValue } from "./input.ts";
import { loadIncident, type IncidentEvidence } from "./incident.ts";
import type { DigestIncident, DigestMetric, DigestTimelineEvent, NightDigest } from "./types.ts";

const sum = (items: IncidentEvidence[], key: "attempts" | "validated" | "rejected" | "pending"): number => items.reduce((total, item) => total + item[key], 0);
const count = (items: IncidentEvidence[], test: (item: IncidentEvidence) => boolean): number => items.filter(test).length;
const metric = (label: string, value: number | null, detail: string): DigestMetric => ({ label, value: value === null ? "Unavailable" : String(value), detail });

function duration(start: string | null, end: string | null): string {
  if (start === null || end === null) return "Unavailable";
  const seconds = Math.floor((Date.parse(end) - Date.parse(start)) / 1000);
  if (seconds < 0) return "Unavailable";
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m ${seconds % 60}s`;
}

function placeholder(id: string, event: RecordValue): IncidentEvidence {
  const githubId = number(event.runId), reason = string(event.reason);
  const result = string(event.event);
  const attention = result === "run.failed" || result === "run.skipped" ? [`${id}: ${result === "run.failed" ? "investigation failed" : "investigation skipped"}${reason ? ` — ${reason}` : "; reason unavailable"}.`] : [`${id}: per-run artifacts are unavailable; inspect the watcher log.`];
  const view: DigestIncident = {
    id, source: "unknown", status: result === "run.failed" ? "Investigation failed" : result === "run.skipped" ? "Investigation skipped" : "Per-run evidence unavailable", tone: "warn",
    repository: null, prNumber: null, prUrl: null, workflowRunId: githubId, workflowUrl: null,
    job: null, jobId: null, failedStep: null,
    sections: [{ heading: "Investigation", lines: [result ? `Watcher event: ${result}.` : "Outcome unavailable.", ...(reason ? [`Recorded reason: ${reason}`] : []), "The per-run report and checkpoint are unavailable."] }]
  };
  return { view, timeline: [], recovery: [], attention, detected: githubId !== null, investigated: false, verified: false, escalated: false, unresolved: true, attempts: 0, validated: 0, rejected: 0, pending: 0 };
}

/** Collect only recognized records; preserve partial evidence and never copy raw logs into HTML. */
export function collectNightDigest(root: string): NightDigest {
  const warnings: string[] = [];
  const rootEntries = entries(root, warnings, true);
  const stateRoot = join(root, "_state");
  const watchRoot = join(stateRoot, "github");
  const stateEntries = entries(stateRoot, warnings);
  const watchFiles = stateEntries.some((entry) => entry.name === "github" && entry.directory)
    ? entries(watchRoot, warnings).filter((entry) => entry.file && entry.name.endsWith(".watch.log.jsonl")) : [];
  const watchRecords: RecordValue[] = [];
  const watchSeen = new Set<string>();
  const openWatches = new Map<string, number>();
  let unmatchedStop = false;
  for (const file of watchFiles) {
    for (const record of readJsonLines(join(watchRoot, file.name), warnings)) {
      const key = canonicalJson(record);
      if (!watchSeen.has(key)) {
        watchSeen.add(key);
        watchRecords.push(record);
        const pid = number(record.pid);
        const watchKey = `${file.name}:${pid === null ? "unknown" : pid}`;
        if (record.event === "watch.started") openWatches.set(watchKey, (openWatches.get(watchKey) ?? 0) + 1);
        if (record.event === "watch.stopped") {
          const open = openWatches.get(watchKey) ?? 0;
          if (pid === null || open === 0) unmatchedStop = true;
          else openWatches.set(watchKey, open - 1);
        }
      }
    }
  }
  if (!watchFiles.length) warnings.push("No watcher log was found. Session timing, poll counts and discovery coverage may be unavailable.");
  if (watchFiles.length > 1) warnings.push("Multiple watcher logs were found; timings span the available records, not necessarily one continuous watcher.");

  const incidents = new Map<string, IncidentEvidence>();
  for (const entry of rootEntries.filter((entry) => entry.directory && entry.name !== "_state")) {
    const path = join(root, entry.name);
    const names = new Set(entries(path, warnings).map((child) => child.name));
    if (!["checkpoint.json", "checkpoints.jsonl", "execution.log.jsonl", "morning-report.json", "repair"].some((name) => names.has(name))) {
      if (names.has("_state")) warnings.push(`${clean(entry.name, 100)} is a nested session; select that directory directly to report its watcher evidence.`);
      continue;
    }
    incidents.set(entry.name, loadIncident(path, entry.name, warnings));
  }

  const watchTimeline: DigestTimelineEvent[] = [];
  const starts: string[] = [], stops: string[] = [], observed: string[] = [];
  let polls = 0, failedPolls = 0, maxListed = 0, truncated = false;
  for (const event of watchRecords) {
    const kind = string(event.event), at = timestamp(event.ts);
    if (at) observed.push(at);
    if (kind === "watch.started" && at) starts.push(at);
    if (kind === "watch.stopped" && at) stops.push(at);
    if (kind === "poll.started") polls++;
    if (kind === "poll.failed") failedPolls++;
    if (kind === "poll.listed") { maxListed = Math.max(maxListed, number(event.listed) ?? 0); if (event.truncated === true || (number(event.malformed) ?? 0) > 0) truncated = true; }
    let identity = typeof event.redlineRunId === "string" && event.redlineRunId.trim() ? event.redlineRunId : null;
    const githubId = number(event.runId), attempt = number(event.attempt);
    if (identity === null && githubId !== null && kind?.startsWith("run.")) identity = `workflow-${githubId}-attempt-${attempt ?? "unknown"}`;
    const runId = identity === null ? null : clean(identity, 180);
    if (identity && runId && kind?.startsWith("run.") && !incidents.has(identity)) incidents.set(identity, placeholder(runId, event));
    const linked = identity === null ? undefined : incidents.get(identity);
    if (linked && linked.view.workflowRunId === null && githubId !== null) linked.view.workflowRunId = githubId;
    if (linked && githubId !== null && kind?.startsWith("run.")) linked.detected = true;
    if (linked && (kind === "run.failed" || kind === "run.skipped")) {
      const reason = string(event.reason);
      const message = `${runId}: ${linked.investigated ? "earlier watcher event recorded" : kind === "run.failed" ? "investigation failed" : "investigation skipped"}${reason ? ` — ${reason}` : "; reason unavailable"}${linked.investigated ? "; see subsequent incident status" : ""}.`;
      if (!linked.attention.includes(message)) linked.attention.push(message);
      // A later completed run can supersede an earlier failure; its event remains on the timeline.
      if (!linked.investigated) linked.unresolved = true;
    }
    if (!["watch.started", "watch.stopped", "poll.failed", "run.started", "run.completed", "run.failed", "run.skipped"].includes(kind ?? "")) continue;
    const source = linked?.view.source ?? "unknown";
    const parts = [runId, githubId === null ? null : `workflow run ${githubId}`, attempt === null ? null : `attempt ${attempt}`, linked?.view.prNumber == null ? null : `PR #${linked.view.prNumber}`, linked?.view.jobId == null ? null : `job ${linked.view.jobId}`, kind === "run.started" && event.resumed === true ? "resumed" : null, string(event.outcome), kind === "poll.failed" ? string(event.code) : null, kind === "poll.failed" ? string(event.message) : null, string(event.reason)].filter((part): part is string => part !== null);
    watchTimeline.push({ timestamp: at, title: ({ "watch.started": "Watcher started", "watch.stopped": "Watcher stopped", "poll.failed": "Monitoring poll failed", "run.started": "Investigation started", "run.completed": "Investigation completed", "run.failed": "Investigation failed", "run.skipped": "Investigation skipped" } as Record<string, string>)[kind ?? ""] ?? "Watcher event", detail: parts.join(" · ") || "No further details recorded.", source, tone: kind === "run.failed" || kind === "poll.failed" ? "bad" : kind === "run.skipped" ? "warn" : "neutral" });
  }
  const items = [...incidents.values()].sort((a, b) => compareCodeUnits(a.view.id, b.view.id));
  const times = (values: string[]): string[] => values.sort(compareCodeUnits);
  const start = times(starts)[0] ?? null;
  const lastStart = starts.at(-1) ?? null;
  const lastStop = times(stops).at(-1) ?? null;
  const allWatchesStopped = [...openWatches.values()].every((count) => count === 0) && !unmatchedStop;
  const end = lastStart !== null && lastStop !== null && lastStop >= lastStart && allWatchesStopped ? lastStop : null;
  const lastObserved = times(observed).at(-1) ?? null;
  const note = end !== null ? "Elapsed wall time between recorded watcher start and stop; it may include gaps." : lastObserved ? `No final watcher stop was recorded. Last watcher event: ${lastObserved} UTC; the watcher may have stopped unexpectedly or still be running.` : "Watcher start and stop are not available in the supplied evidence.";
  if (starts.length > 1) warnings.push(`${starts.length} watcher starts were recorded; elapsed time can include interruptions or separate sessions.`);
  if (end === null && starts.length) warnings.push("No final watcher stop was recorded; session duration and final status are unavailable.");
  if (failedPolls) warnings.push(`${failedPolls} monitoring poll failure(s) were recorded; uninterrupted coverage is not established.`);
  if (truncated) warnings.push("A watcher listing was truncated or had malformed entries; failure counts may be incomplete.");
  warnings.push("Counts describe recorded evidence, not every failure in GitHub. Watcher lookback can include failures from before this session.");
  warnings.push("Raw logs, Markdown, diffs and worker output are not embedded. Sensitive values are filtered on a best-effort basis; review before sharing.");

  const fixtureCount = count(items, (item) => item.view.source === "fixture");
  const investigated = count(items, (item) => item.investigated);
  const verified = count(items, (item) => item.verified);
  const escalated = count(items, (item) => item.escalated);
  const unresolved = count(items, (item) => item.unresolved);
  const attempts = sum(items, "attempts"), validated = sum(items, "validated"), rejected = sum(items, "rejected"), pending = sum(items, "pending");
  const pullRequests = new Set(items.filter((item) => item.investigated && item.view.repository !== null && item.view.prNumber !== null)
    .map((item) => `${item.view.repository}#${item.view.prNumber}`)).size;
  const unknownPrs = count(items, (item) => item.investigated && (item.view.repository === null || item.view.prNumber === null));
  const detected = count(items, (item) => item.detected);
  const hasListing = watchRecords.some((event) => event.event === "poll.listed" && number(event.listed) !== null);
  const available = watchRecords.length > 0 || items.length > 0;
  const failureValue = detected === 0 && !hasListing ? "Unavailable" : maxListed > detected ? `At least ${maxListed}` : String(detected);
  const prValue = !available || (unknownPrs > 0 && pullRequests === 0) ? "Unavailable" : unknownPrs > 0 ? `At least ${pullRequests}` : String(pullRequests);
  const metrics: DigestMetric[] = [
    metric("Monitoring polls", watchRecords.length ? polls : null, "Unique recorded poll.started events; missing records are not inferred."),
    { label: "Failures detected", value: failureValue, detail: `Distinct incident records; watcher listings may be incomplete. ${fixtureCount} fixture/test run(s) are included.` },
    { label: "PRs investigated", value: prValue, detail: "Distinct recorded repository and PR associations with investigation evidence; missing associations are unknown." },
    metric("Verified plans", available ? verified : null, "Plan dry-runs, not completed repairs."),
    metric("Repair attempts", available ? attempts : null, "Distinct recorded attempt directories, including incomplete attempts."),
    metric("Validated repairs", available ? validated : null, "Strict worker, scope and local check evidence; not merged or Sonar-validated."),
    metric("Escalations", available ? escalated : null, "Recorded escalation outcomes or plans."),
    metric("Awaiting human approval", available ? pending : null, "Recorded eligible handoffs or proposals awaiting a decision.")
  ];
  const outcomes: DigestMetric[] = [
    metric("Investigated failures", available ? investigated : null, "Diagnosis or investigation count recorded."),
    metric("Verified plans", available ? verified : null, "Verification is a plan dry-run."),
    metric("Repair attempts", available ? attempts : null, "Recorded attempts; a directory alone does not establish worker launch."),
    metric("Validated repairs", available ? validated : null, "Recorded worker success and passing required local checks; human review still applies."),
    metric("Rejected attempts", available ? rejected : null, "Only decisions bound to the recorded proposal are counted."),
    metric("Escalated cases", available ? escalated : null, "Human decision is required."),
    metric("Unresolved incidents", available ? unresolved : null, "Missing evidence, escalations, failed verification or pending action.")
  ];
  const timeline = [...watchTimeline, ...items.flatMap((item) => item.timeline)].sort((a, b) => {
    if (a.timestamp === null && b.timestamp !== null) return 1;
    if (a.timestamp !== null && b.timestamp === null) return -1;
    return compareCodeUnits(a.timestamp ?? "", b.timestamp ?? "") || compareCodeUnits(a.title, b.title) || compareCodeUnits(a.detail, b.detail);
  });
  const recovery = items.flatMap((item) => item.recovery);
  if (failedPolls) recovery.push(`${failedPolls} watcher poll failure(s) were recorded; see the timeline for recorded codes.`);
  const attention = [...new Set(items.flatMap((item) => item.attention))].sort(compareCodeUnits);
  if (!available) attention.push("Session evidence is unavailable; verify the selected runs directory and source files.");
  return {
    session: { start, end, duration: duration(start, end), status: end ? "Recorded watcher stop" : start ? "Final status unavailable" : "Session timing unavailable", note },
    metrics, outcomes, timeline, incidents: items.map((item) => item.view), recovery,
    attention, warnings: [...new Set(warnings)].sort(compareCodeUnits)
  };
}
