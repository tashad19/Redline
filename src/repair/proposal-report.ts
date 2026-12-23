import type { CheckResult, RepairProposal } from "./direct-run.ts";

export const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const badgeClass = (value: string): string =>
  value === "passed" || value === "ready_for_review" || value === "low" || value === "ok" ? "good" : value === "failed" || value === "high" || value === "unknown" || value === "timed_out" || value === "error" ? "bad" : "warn";

const badge = (value: string): string => `<span class="badge ${badgeClass(value)}">${escapeHtml(value.replace(/_/g, " "))}</span>`;

function renderDiff(diff: string): string {
  if (diff === "") return '<p class="muted">No diff: the worker changed no file.</p>';
  return `<pre class="diff">${diff
    .split("\n")
    .map((line) => {
      const cls = line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ") ? "meta" : line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
      return `<span class="${cls}">${escapeHtml(line)}</span>`;
    })
    .join("\n")}</pre>`;
}

function renderChecks(title: string, checks: CheckResult[]): string {
  if (checks.length === 0) return `<h3>${escapeHtml(title)}</h3><p class="muted">not run</p>`;
  return `<h3>${escapeHtml(title)}</h3>${checks
    .map(
      (check) => `<details><summary>${badge(check.status)} <code>${escapeHtml(check.command)}</code> exit code ${check.exitCode === null ? "none" : check.exitCode}${check.durationMs === null ? "" : `, ${(check.durationMs / 1000).toFixed(1)} s`}${check.note === null ? "" : ` &mdash; ${escapeHtml(check.note)}`}</summary><pre>${escapeHtml(check.outputTail === "" ? "(no output captured)" : check.outputTail)}</pre>${check.outputTruncated ? '<p class="muted">Output truncated to its last 64 KiB; the full log is on disk.</p>' : ""}</details>`
    )
    .join("")}`;
}

const list = (items: readonly string[]): string => (items.length === 0 ? '<p class="muted">none</p>' : `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`);

/** The decision recorded for a proposal, when there is one. */
export type RecordedDecision = { decision: "approved" | "rejected"; decidedAt: string; note: string } | null;

export function renderProposalHtml(proposal: RepairProposal, options: { live: boolean; token?: string; decision?: RecordedDecision }): string {
  const { ci, repair, tests, sonar, risk } = proposal;
  const canApprove = proposal.readiness === "ready_for_review";
  const decision = options.decision ?? null;
  const controls = decision
    ? `<p>${badge(decision.decision === "approved" ? "ok" : "failed")} Decision recorded: <strong>${escapeHtml(decision.decision)}</strong> at ${escapeHtml(decision.decidedAt)}${decision.note === "" ? "" : ` &mdash; ${escapeHtml(decision.note)}`}. Nothing has been applied, committed, pushed or merged.</p>`
    : options.live
      ? `<form id="decision"><label>Note (optional) <input id="note" maxlength="500" size="60"></label><br><button type="button" id="approve" class="approve" ${canApprove ? "" : "disabled"}>Approve this repair</button> <button type="button" id="reject" class="reject">Reject this repair</button>${canApprove ? "" : `<p class="muted">Approval is disabled: readiness is "${escapeHtml(proposal.readiness.replace(/_/g, " "))}". Only a rejection can be recorded.</p>`}<p class="muted">Approving only records your decision. It does not apply, commit, push or merge anything.</p><p id="result" role="status"></p></form>`
      : `<p class="muted">These controls are inactive in a saved file. Run <code>npm run spike -- --review-repair --run-id ${escapeHtml(proposal.runId)}</code> to open this proposal with working approve and reject buttons.</p><button disabled>Approve</button> <button disabled>Reject</button>`;
  const script = options.live
    ? `<script>
const token = ${JSON.stringify(options.token ?? "")};
async function decide(kind) {
  const result = document.getElementById('result');
  result.textContent = 'Recording...';
  try {
    const response = await fetch('/decision', { method: 'POST', headers: { 'content-type': 'application/json', 'x-redline-token': token }, body: JSON.stringify({ decision: kind, note: document.getElementById('note').value }) });
    const body = await response.json();
    result.textContent = response.ok ? 'Recorded: ' + body.decision + '. Reloading...' : 'Not recorded: ' + body.error;
    if (response.ok) setTimeout(() => location.reload(), 600);
  } catch (error) { result.textContent = 'Not recorded: ' + error; }
}
document.getElementById('approve')?.addEventListener('click', () => decide('approved'));
document.getElementById('reject')?.addEventListener('click', () => decide('rejected'));
</script>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Redline repair proposal - ${escapeHtml(ci.repository)} run ${ci.runId}</title>
<style>
body{font:15px/1.5 system-ui,Segoe UI,sans-serif;margin:0;background:#f5f6f8;color:#1b1f24}
main{max-width:1100px;margin:0 auto;padding:24px}
h1{margin:0 0 4px;font-size:24px} h2{margin:0 0 8px;font-size:17px;border-bottom:1px solid #d8dde3;padding-bottom:4px} h3{margin:12px 0 4px;font-size:15px}
section{background:#fff;border:1px solid #d8dde3;border-radius:8px;padding:16px 20px;margin:16px 0}
.badge{display:inline-block;padding:1px 9px;border-radius:10px;font-size:12px;font-weight:600;color:#fff;background:#6b7280}
.badge.good{background:#1a7f37}.badge.bad{background:#cf222e}.badge.warn{background:#9a6700}
pre{background:#0d1117;color:#e6edf3;padding:12px;border-radius:6px;overflow:auto;font-size:12.5px;max-height:480px}
pre.diff span{display:block;white-space:pre}.diff .add{background:#12361f;color:#7ee787}.diff .del{background:#4a1c22;color:#ffa198}.diff .hunk{color:#79c0ff}.diff .meta{color:#8b949e}
code{background:#eef0f3;padding:1px 5px;border-radius:4px;font-size:13px}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #d8dde3;padding:4px 8px;text-align:left;vertical-align:top}
.muted{color:#5b6570}.headline{font-size:16px;margin:8px 0}
button{font-size:15px;padding:8px 18px;border-radius:6px;border:1px solid #888;cursor:pointer}button:disabled{opacity:.45;cursor:not-allowed}
.approve{background:#1a7f37;color:#fff;border-color:#1a7f37}.reject{background:#cf222e;color:#fff;border-color:#cf222e}
</style></head><body><main>
<h1>Redline repair proposal</h1>
<p class="muted">Generated ${escapeHtml(proposal.generatedAt)} &middot; run <code>${escapeHtml(proposal.runId)}</code> &middot; plan digest <code>${escapeHtml(proposal.planDigest.slice(0, 16))}&hellip;</code></p>
<section><h2>Outcome</h2>
<p class="headline">${badge(proposal.readiness)} ${escapeHtml(proposal.headline)}</p>
<p>Risk classification: ${badge(risk.classification)} (planner said ${escapeHtml(risk.planned)}). Tirion repair status: ${badge(repair.status)}</p>
<h3>Human decision</h3>${controls}</section>
<section><h2>CI run and failing job</h2><table>
<tr><th>Repository</th><td>${escapeHtml(ci.repository)}</td></tr>
<tr><th>Workflow run</th><td><a href="${escapeHtml(ci.runUrl)}">${escapeHtml(ci.workflow)} #${ci.runId}</a>, attempt ${ci.attempt}</td></tr>
<tr><th>Failing job / step</th><td>${escapeHtml(ci.job)} / ${escapeHtml(ci.failedStep ?? "unknown")}${ci.command === null ? "" : ` (<code>${escapeHtml(ci.command)}</code>)`}</td></tr>
<tr><th>Commit</th><td><code>${escapeHtml(ci.commit)}</code>${ci.branch === null ? "" : ` on ${escapeHtml(ci.branch)}`}</td></tr>
<tr><th>Pull request</th><td>${ci.pullRequest === null ? "none" : `<a href="${escapeHtml(ci.pullRequest.url)}">#${ci.pullRequest.number} ${escapeHtml(ci.pullRequest.title)}</a>`}</td></tr></table>
<h3>Failure summary</h3><p>${escapeHtml(proposal.failureSummary)}</p></section>
<section><h2>Root cause and evidence</h2>
<p>${escapeHtml(proposal.diagnosis.rootCause)}</p>
<p class="muted">Category ${escapeHtml(proposal.diagnosis.category)}, confidence ${Math.round(proposal.diagnosis.confidence * 100)}%. Investigated by ${escapeHtml(proposal.diagnosis.investigator.agent)} using ${escapeHtml(proposal.diagnosis.investigator.provider)} (${escapeHtml(proposal.diagnosis.investigator.kind)}). Each evidence line was checked against the CI log.</p>
<pre>${escapeHtml(proposal.diagnosis.evidence.map((item) => `L${item.line}: ${item.text}`).join("\n"))}</pre>
<p><strong>Investigator's recommended action:</strong> ${escapeHtml(proposal.diagnosis.recommendedAction)}</p></section>
<section><h2>Files and functions implicated</h2>
<h3>Files in scope</h3>${list(proposal.implicated.files)}
<h3>Functions</h3>${list(proposal.implicated.functions)}<p class="muted">${escapeHtml(proposal.implicated.functionsSource)}</p>
<h3>Localization</h3>${list(proposal.implicated.localization)}</section>
<section><h2>Repair plan</h2><p>${escapeHtml(proposal.plan.summary)}</p><p class="muted">Action ${escapeHtml(proposal.plan.action)}, risk ${escapeHtml(proposal.plan.risk)}, rule ${escapeHtml(proposal.plan.rule)}. ${escapeHtml(proposal.plan.safetyRationale)}</p><h3>Required verification</h3>${list(proposal.plan.requiredVerification)}</section>
<section><h2>Tirion repair</h2>
<p>Status ${badge(repair.status)}. Provider/model pinned to <code>${escapeHtml(repair.worker.provider)}</code> / <code>${escapeHtml(repair.worker.model)}</code>.</p>
${repair.reasons.length === 0 ? "" : `<h3>Reasons</h3>${list(repair.reasons)}`}
<table><tr><th>Launched</th><td>${repair.worker.launched ? "yes" : "no"}</td></tr>
<tr><th>Session</th><td>${escapeHtml(repair.worker.sessionId ?? "none")}</td></tr>
<tr><th>Exit code / outcome</th><td>${repair.worker.exitCode === null ? "none" : repair.worker.exitCode} / ${escapeHtml(repair.worker.outcomeStatus ?? "none")}${repair.worker.timedOut ? " (hit its deadline)" : ""}</td></tr>
<tr><th>Duration</th><td>${repair.worker.durationMs === null ? "n/a" : `${(repair.worker.durationMs / 1000).toFixed(1)} s`}</td></tr>
<tr><th>Tool calls / provider requests</th><td>${repair.worker.toolCalls ?? "n/a"} / ${repair.worker.providerRequests ?? "n/a"}</td></tr>
<tr><th>Configured / effective model</th><td>${escapeHtml(repair.worker.configuredModel ?? "n/a")} / ${escapeHtml(repair.worker.effectiveModel ?? "n/a")}</td></tr>
<tr><th>Guard hook</th><td>${repair.worker.guard === null ? "n/a" : `${repair.worker.guard.guarded ? "covered the whole session" : "NOT fully verified"}; ${repair.worker.guard.allowed} allowed, ${repair.worker.guard.denied} denied`}</td></tr></table>
${repair.worker.evidenceProblems.length === 0 ? "" : `<h3>Worker evidence problems</h3>${list(repair.worker.evidenceProblems)}`}
<h3>Steps</h3><table>${repair.steps.map((item) => `<tr><td>${badge(item.status)}</td><td>${escapeHtml(item.name)}</td><td>${escapeHtml(item.detail)}</td></tr>`).join("")}</table>
<h3>Isolation actually used</h3>${list(repair.isolation)}
<p class="muted">Authoritative repository ${repair.authoritativeRepository === null ? "state could not be compared" : repair.authoritativeRepository.unchanged ? "unchanged (HEAD, status and refs fingerprint identical before and after)" : "<strong>CHANGED</strong>"}.</p></section>
<section><h2>Changed files and diff</h2>
${repair.changedFiles.length === 0 ? '<p class="muted">No file changed.</p>' : `<table><tr><th>File</th><th>+</th><th>-</th></tr>${repair.changedFiles.map((file) => `<tr><td><code>${escapeHtml(file.path)}</code></td><td>${file.additions ?? "bin"}</td><td>${file.deletions ?? "bin"}</td></tr>`).join("")}</table>`}
${repair.validation === null ? "" : `<p>Scope validation: ${badge(repair.validation.status)}${repair.validation.violations.length > 0 ? ` &mdash; ${escapeHtml(repair.validation.violations.map((v) => `${v.kind} ${v.path ?? ""}`).join("; "))}` : ""}</p>`}
${renderDiff(repair.diff)}${repair.diffTruncated ? '<p class="muted">Diff truncated in this view; the full patch is on disk.</p>' : ""}
${repair.patchPath === null ? "" : `<p class="muted">Patch file: <code>${escapeHtml(repair.patchPath)}</code> (apply it yourself with <code>git apply</code> in a clone at ${escapeHtml(ci.commit.slice(0, 12))}).</p>`}</section>
<section><h2>Tests executed</h2><p>${escapeHtml(tests.summary)}</p>
<p>Failure reproduced before the repair: ${tests.reproduced === null ? "not determined" : tests.reproduced ? "yes (npm test failed on the unmodified clone)" : "no"}</p>
${renderChecks("Before the repair (unmodified clone)", tests.before)}${renderChecks("After the repair (modified copy)", tests.after)}</section>
<section><h2>SonarQube evidence</h2><p>${badge(sonar.analysisKind === "pull_request" ? "ok" : "warn")} <strong>${escapeHtml(sonar.analysisKind.replace(/_/g, " "))}</strong>. ${escapeHtml(sonar.statement)}</p>
<p class="muted">Status ${escapeHtml(sonar.status)}${sonar.projectKey === null ? "" : `, project ${escapeHtml(sonar.projectKey)}`}${sonar.fetchedAt === null ? "" : `, fetched ${escapeHtml(sonar.fetchedAt)}`}. Read-only; nothing was written to SonarQube.</p>
<pre>${escapeHtml(sonar.lines.join("\n"))}</pre></section>
<section><h2>Risk and escalation</h2><p>Classification ${badge(risk.classification)}</p>${list(risk.reasons)}<h3>Reasons for escalation / caveats</h3>${list(risk.escalation)}</section>
</main>${script}</body></html>
`;
}

export function renderProposalMarkdown(proposal: RepairProposal): string {
  const lines: string[] = [];
  const { ci, repair, tests, sonar, risk } = proposal;
  lines.push(`# Redline repair proposal`, "", `Run \`${proposal.runId}\` - ${ci.repository} - ${ci.workflow} #${ci.runId} (attempt ${ci.attempt})`, "");
  lines.push(`**${proposal.readiness.replace(/_/g, " ")}**: ${proposal.headline}`, "", `Tirion repair status: **${repair.status}** - risk: **${risk.classification}** (planned ${risk.planned})`, "");
  lines.push("## Failure", `- Job / step: ${ci.job} / ${ci.failedStep ?? "unknown"}`, `- Commit: ${ci.commit}${ci.branch === null ? "" : ` on ${ci.branch}`}`, `- Summary: ${proposal.failureSummary}`, "");
  lines.push("## Root cause", proposal.diagnosis.rootCause, "", "```text", ...proposal.diagnosis.evidence.map((item) => `L${item.line}: ${item.text}`), "```", "");
  lines.push("## Implicated", `- Files: ${proposal.implicated.files.join(", ")}`, `- Functions: ${proposal.implicated.functions.join("; ") || "none (" + proposal.implicated.functionsSource + ")"}`, "");
  lines.push("## Tirion", `- Launched: ${repair.worker.launched}; session ${repair.worker.sessionId ?? "none"}; exit ${repair.worker.exitCode ?? "none"}; outcome ${repair.worker.outcomeStatus ?? "none"}`);
  for (const reason of repair.reasons) lines.push(`- Reason: ${reason}`);
  for (const problem of repair.worker.evidenceProblems) lines.push(`- Evidence problem: ${problem}`);
  lines.push("", "## Changed files", ...(repair.changedFiles.length === 0 ? ["none"] : repair.changedFiles.map((file) => `- ${file.path} (+${file.additions ?? "bin"} -${file.deletions ?? "bin"})`)), "", "```diff", repair.diff.trimEnd(), "```", "");
  lines.push("## Tests", tests.summary, "");
  for (const [label, checks] of [["before", tests.before], ["after", tests.after]] as const) for (const check of checks) lines.push(`- ${label}: \`${check.command}\` ${check.status}${check.exitCode === null ? "" : ` (exit ${check.exitCode})`}`);
  lines.push("", "## SonarQube", `- ${sonar.analysisKind}: ${sonar.statement}`, "", "## Risk and escalation", ...risk.reasons.map((r) => `- ${r}`), ...risk.escalation.map((r) => `- escalation: ${r}`), "", "## Approval", proposal.approval.note, "");
  return lines.join("\n");
}
