import { fence, inline } from "../engine/markdown.ts";
import { isAttributable, type SonarGate, type SonarIntelligence, type SonarIssue } from "./types.ts";

const LISTED_ISSUES = 15;

function gateWords(gate: SonarGate): string {
  switch (gate.status) {
    case "OK":
      return "**PASSED** (OK)";
    case "WARN":
      return "**WARNING** (WARN)";
    case "ERROR":
      return "**FAILED** (ERROR)";
    case "NONE":
      return "**NO QUALITY GATE** attached to this analysis (NONE); this is not a pass";
  }
}

/** One line for the quality gate. Missing data is `UNAVAILABLE`, which is never worded like a pass or a fail. */
export function describeGate(sonar: SonarIntelligence): string {
  if (sonar.qualityGate === null) return `**NOT ASSESSED**: ${inline(sonar.reason ?? "no data")}`;
  if (sonar.qualityGate.state === "unavailable") {
    return `**UNAVAILABLE** (\`${sonar.qualityGate.code}\`): ${inline(sonar.qualityGate.reason)}. This is not a pass and not a fail.`;
  }
  const words = gateWords(sonar.qualityGate.data);
  return isAttributable(sonar.analysis) ? words : `${words} for ${sonar.analysis?.scope === "baseline_main" ? "the main-branch baseline" : "a different commit"}, not evidence about this change`;
}

function describeAnalysis(sonar: SonarIntelligence): string[] {
  const { analysis, subject } = sonar;
  if (analysis === null) return [];
  const what =
    analysis.scope === "pull_request"
      ? `**pull request analysis** (#${inline(analysis.pullRequest ?? "?")}${analysis.branch ? `, branch \`${inline(analysis.branch)}\`` : ""})`
      : analysis.scope === "branch"
        ? `**branch analysis** (\`${inline(analysis.branch ?? "?")}\`)`
        : `**main-branch baseline only** (\`${inline(analysis.branch ?? "?")}\`), not an analysis of this change`;
  const commit =
    analysis.commitMatch === "exact"
      ? `commit \`${inline(analysis.commitSha ?? "")}\` is the failing commit`
      : analysis.commitMatch === "different"
        ? `commit \`${inline(analysis.commitSha ?? "")}\` is **not** the failing commit \`${inline(subject.commitSha)}\``
        : "SonarQube did not say which commit it analysed";
  return [
    `- Findings are from: ${what}, analysed ${inline(analysis.analysisDate ?? "at an unreported time")}; ${commit}`,
    `- Why this analysis: ${inline(analysis.note)}`
  ];
}

function describeMetrics(sonar: SonarIntelligence): string {
  if (sonar.metrics === null) return "- Metrics: not retrieved";
  if (sonar.metrics.state === "unavailable") return `- Metrics: **unavailable** (\`${sonar.metrics.code}\`): ${inline(sonar.metrics.reason)}`;
  const shown = sonar.metrics.data.map((metric) => `${metric.key} ${metric.value === null ? "not reported" : inline(metric.value)}`);
  return `- Metrics: ${shown.join(" · ")}`;
}

function issueLine(issue: SonarIssue): string {
  const where = issue.path === null ? "(no file)" : `${issue.path}${issue.line === null ? "" : `:${issue.line}`}`;
  return `[${issue.severity ?? "?"} ${issue.type ?? "?"}]${issue.inChangedFile ? " (changed file)" : ""} ${where} - ${issue.message}${issue.rule === null ? "" : ` (${issue.rule})`}`;
}

function describeIssues(sonar: SonarIntelligence): string[] {
  if (sonar.issues === null) return ["- Issues: not retrieved"];
  if (sonar.issues.state === "unavailable") return [`- Issues: **unavailable** (\`${sonar.issues.code}\`): ${inline(sonar.issues.reason)}`];
  const { items, total, truncated, query } = sonar.issues.data;
  const header = `- Open issues${query === "changed_files" ? " in files this change touches" : ""}: ${total}${truncated ? ` (only ${items.length} retrieved; absent issues are not proof they do not exist)` : ""}`;
  if (items.length === 0) return [header];
  const lines = items.slice(0, LISTED_ISSUES).map(issueLine);
  if (items.length > LISTED_ISSUES) lines.push(`... and ${items.length - LISTED_ISSUES} more retrieved`);
  // Issue text comes from the code under analysis, so it is shown as inert text, never as Markdown.
  return [`${header}; most severe first (text below is untrusted data from SonarQube):`, "", fence(lines)];
}

/** The `## SonarQube` section of the morning report. `notes` is what the repair plan recorded about Sonar's effect on its decision. */
export function describeSonar(sonar: SonarIntelligence | undefined, notes: readonly string[]): string[] {
  const effect = notes.length > 0 ? notes.map((note) => `- ${inline(note)}`) : ["- Not recorded for this plan."];
  if (sonar === undefined) return ["- SonarQube: no data was supplied to the report; nothing was assessed.", "", "How SonarQube affected the repair decision:", "", ...effect];
  const lines: string[] = [];
  if (sonar.status === "not_configured" || sonar.status === "not_applicable") {
    lines.push(`- SonarQube: **${sonar.status === "not_configured" ? "not configured" : "not queried"}**: ${inline(sonar.reason ?? "")}`);
    lines.push("- Quality gate: **not assessed**. No quality gate result exists for this change.");
  } else {
    lines.push(
      `- SonarQube data: **${sonar.status}** for project \`${inline(sonar.projectKey ?? "?")}\` on ${inline(sonar.host ?? "?")}, fetched ${inline(sonar.fetchedAt ?? "?")} (read-only)`
    );
    if (sonar.status === "unavailable" || sonar.status === "partial") {
      lines.push(`- What is missing: ${inline(sonar.reason ?? "unknown")}${sonar.reasonCode ? ` (\`${sonar.reasonCode}\`)` : ""}`);
    }
    lines.push(...describeAnalysis(sonar));
    lines.push(`- Quality gate: ${describeGate(sonar)}`);
    if (sonar.qualityGate?.state === "available") {
      const failing = sonar.qualityGate.data.conditions.filter((condition) => condition.status === "ERROR" || condition.status === "WARN");
      for (const condition of failing) {
        lines.push(`  - ${condition.status} \`${inline(condition.metric)}\`: actual ${inline(condition.actual ?? "n/a")}, ${inline(condition.comparator ?? "")} ${inline(condition.threshold ?? "")}`.trimEnd());
      }
    }
    if (sonar.analysis !== null) {
      lines.push(describeMetrics(sonar));
      lines.push(...describeIssues(sonar));
    }
  }
  return [...lines, "", "How SonarQube affected the repair decision:", "", ...effect];
}
