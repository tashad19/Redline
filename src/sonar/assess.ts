import { normalizePath } from "../engine/investigator/log-view.ts";
import type { RiskLevel } from "../engine/types.ts";
import { isAttributable, type SonarIntelligence, type SonarIssue } from "./types.ts";

export type SonarAssessment = {
  /** Set when an automated repair must not be attempted: a human decides. `risk` is the risk the escalation records. */
  escalate: { rule: string; risk: RiskLevel; rationale: string } | null;
  /** The lowest risk an automated repair may be given; `low` means Sonar asks for nothing more. */
  riskFloor: RiskLevel;
  /** What to check after a fix, because of what Sonar said. */
  verification: string[];
  /** One line saying what Sonar contributed, for the plan, the verifier and the report. */
  summary: string;
};

const SEVERE = new Set(["BLOCKER", "CRITICAL"]);

const noEffect = (summary: string): SonarAssessment => ({ escalate: null, riskFloor: "low", verification: [], summary });

function inScope(issues: readonly SonarIssue[], expectedFiles: readonly string[]): SonarIssue[] {
  const expected = new Set(expectedFiles.map(normalizePath));
  return issues.filter((issue) => issue.path !== null && expected.has(normalizePath(issue.path)));
}

/**
 * What SonarQube's findings mean for a repair that would change `expectedFiles`. It can only make the outcome stricter:
 * missing or partial data, a vulnerability in a file the fix would change, or a failed gate never unlocks anything.
 * Data about the main branch, or about a different commit, is reported but is not treated as the state of this change.
 */
export function assessSonar(sonar: SonarIntelligence | undefined, expectedFiles: readonly string[]): SonarAssessment {
  if (sonar === undefined) return noEffect("SonarQube was not consulted; no Sonar assessment was made, which is not a passing quality gate.");
  if (sonar.status === "not_configured" || sonar.status === "not_applicable") {
    return noEffect(`SonarQube was not consulted (${sonar.reason ?? sonar.status}); no Sonar assessment was made, which is not a passing quality gate.`);
  }
  if (sonar.status === "unavailable") {
    return {
      escalate: {
        rule: "sonar-unavailable",
        risk: "unknown",
        rationale: `SonarQube is configured but its data is unavailable (${sonar.reasonCode ?? "unknown"}); missing data is not a passing quality gate, so a human decides.`
      },
      riskFloor: "unknown",
      verification: [],
      summary: `SonarQube data is unavailable (${sonar.reasonCode ?? "unknown"}), so an automated repair is not attempted.`
    };
  }

  const gate = sonar.qualityGate?.state === "available" ? sonar.qualityGate.data : null;
  const issues = sonar.issues?.state === "available" ? sonar.issues.data : null;
  if (gate === null || issues === null || issues.truncated) {
    const why = gate === null ? "the quality gate could not be read" : issues === null ? "the issues could not be read" : `only ${issues.items.length} of ${issues.total} issues were retrieved`;
    return {
      escalate: { rule: "sonar-incomplete", risk: "unknown", rationale: `SonarQube's findings are incomplete (${why}), so Redline cannot rule out a problem in the files it would change.` },
      riskFloor: "unknown",
      verification: [],
      summary: `SonarQube's findings are incomplete (${why}), so an automated repair is not attempted.`
    };
  }

  const attributable = isAttributable(sonar.analysis);
  const here = inScope(issues.items, expectedFiles);
  const vulnerabilities = here.filter((issue) => issue.type === "VULNERABILITY");
  const severe = here.filter((issue) => issue.severity !== null && SEVERE.has(issue.severity));
  const verification: string[] = [];
  const facts: string[] = [];

  if (!attributable) {
    const what = sonar.analysis?.scope === "baseline_main" ? "the main-branch baseline" : "an analysis of a different commit";
    facts.push(`the findings are ${what}, not this change`);
    verification.push("Run a new SonarQube analysis of the fix; the figures available now do not describe this change");
  } else if (gate.status === "ERROR") {
    facts.push("the quality gate of this analysis is failing");
    verification.push("SonarQube quality gate must pass on a new analysis of the fix");
  } else if (gate.status === "NONE") {
    facts.push("no quality gate is attached to this analysis");
  }
  if (here.length > 0) facts.push(`${here.length} open issue${here.length === 1 ? "" : "s"} in files the fix would change`);

  if (vulnerabilities.length > 0) {
    return {
      escalate: {
        rule: "sonar-vulnerability-in-scope",
        risk: "high",
        rationale: `SonarQube reports ${vulnerabilities.length} open vulnerabilit${vulnerabilities.length === 1 ? "y" : "ies"} in files the fix would change; security-relevant code needs a human.`
      },
      riskFloor: "high",
      verification,
      summary: `SonarQube reports an open vulnerability in a file the fix would change, so an automated repair is not attempted.`
    };
  }
  const raise = (attributable && gate.status === "ERROR") || severe.length > 0;
  return {
    escalate: null,
    riskFloor: raise ? "medium" : "low",
    verification,
    summary: `${facts.length > 0 ? `SonarQube: ${facts.join("; ")}.` : "SonarQube reports nothing that affects this repair."}${raise ? " The repair risk is at least medium." : ""}`
  };
}
