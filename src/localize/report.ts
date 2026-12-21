import { inline } from "../engine/markdown.ts";
import type { Localization } from "./types.ts";

const STATUS_WORDS: Record<Localization["status"], string> = {
  localized: "**related changed files found**",
  no_candidates: "**no related changed file found**",
  unavailable: "**unavailable** (the analysis could not run; this is not a finding)",
  not_applicable: "**not applicable**"
};

/** The `## Failure localisation` section. Paths and specifiers come from logs and repositories, so they are shown as inert text. */
export function describeLocalization(localization: Localization | undefined, notes: readonly string[]): string[] {
  const effect = notes.length > 0 ? notes.map((note) => `- ${inline(note)}`) : ["- Not recorded for this plan."];
  if (localization === undefined) return ["- Test-to-source localization: no data was supplied to the report.", "", "How localisation affected the repair decision:", "", ...effect];

  const lines = [`- Test-to-source localization: ${STATUS_WORDS[localization.status]}${localization.detail === null ? "" : `: ${inline(localization.detail)}`}`];
  if (localization.status !== "not_applicable" || localization.failingTests.length > 0) {
    lines.push(`- Method: static analysis of import statements read (read-only) from the repository at commit \`${inline(localization.commitSha)}\`; no model took part`);
  }
  if (localization.failingTests.length > 0) {
    lines.push("- Failing test files named by the job log:");
    for (const test of localization.failingTests) {
      const where = test.evidence.map((item) => `L${item.line}`).join(", ");
      lines.push(`  - \`${inline(test.path)}\` (${where}; ${test.read === "read" ? "read" : test.read === "not_read" ? "not read" : test.read})`);
    }
  }
  if (localization.candidates.length > 0) {
    lines.push("- Changed source files related to a failing test:");
    for (const candidate of localization.candidates) {
      const verdict = candidate.confirmed ? "**confirmed** (a failing test imports it directly)" : `**not confirmed** (${candidate.relationship.replace("_", " ")}); needs a human`;
      lines.push(`  - \`${inline(candidate.path)}\`: ${verdict}`);
      for (const link of candidate.links) {
        lines.push(`    - from failing test \`${inline(link.testFile)}\`:`);
        for (const edge of link.chain) {
          const alternatives = edge.ambiguousWith.length > 0 ? ` (could also mean ${edge.ambiguousWith.map((path) => `\`${inline(path)}\``).join(", ")})` : "";
          lines.push(`      - \`${inline(edge.from)}\` line ${edge.line} ${edge.form === "require" ? "requires" : "imports"} \`${inline(edge.specifier)}\` → \`${inline(edge.to)}\`${alternatives}`);
        }
      }
    }
  }
  const others = localization.otherChangedFiles;
  if (localization.status === "localized" || localization.status === "no_candidates") {
    const describe = (role: string): string => others.filter((file) => file.role === role).map((file) => `\`${inline(file.path)}\``).join(", ");
    if (others.some((file) => file.role === "unrelated")) lines.push(`- Changed files with no demonstrated relationship to a failing test: ${describe("unrelated")}`);
    if (others.some((file) => file.role === "test_file")) lines.push(`- Changed test files (never treated as the implementation): ${describe("test_file")}`);
    if (others.some((file) => file.role === "not_code")) lines.push(`- Changed files that are not source code: ${describe("not_code")}`);
  }
  if (localization.unresolvedImports.length > 0) {
    lines.push(`- Imports that matched no file at that commit: ${localization.unresolvedImports.map((item) => `\`${inline(item.from)}:${item.line}\` "${inline(item.specifier)}" (${item.reason.replace("_", " ")})`).join("; ")}`);
  }
  const { limits } = localization;
  const caveats = [
    limits.budgetExhausted ? "the file read budget ran out, so indirect relationships may be missing" : "",
    limits.failingTestsOmitted > 0 ? `${limits.failingTestsOmitted} further failing test file(s) were not analysed` : "",
    limits.unreadableFiles > 0 ? `${limits.unreadableFiles} file(s) could not be read` : "",
    limits.nonRelativeImportsSkipped > 0 ? `${limits.nonRelativeImportsSkipped} package or alias import(s) were not followed` : ""
  ].filter((text) => text !== "");
  if (limits.filesRead > 0) lines.push(`- Files read: ${limits.filesRead}${caveats.length > 0 ? `; limits: ${caveats.join("; ")}` : ""}`);
  return [...lines, "", "How localisation affected the repair decision:", "", ...effect];
}
