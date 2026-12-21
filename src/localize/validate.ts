import { cleanLogLine, normalizePath, normalizeText } from "../engine/investigator/log-view.ts";
import type { FailedCiRun } from "../engine/types.ts";
import { isCandidatePath, safeRepoPath } from "./paths.ts";
import type { ImportEdge, Localization, Relationship } from "./types.ts";

function chainProblems(chain: readonly ImportEdge[], testFile: string, candidate: string): string[] {
  const problems: string[] = [];
  if (chain.length === 0) return [`the chain from ${testFile} to ${candidate} is empty`];
  if (chain[0]?.from !== testFile) problems.push(`the chain to ${candidate} does not start at ${testFile}`);
  if (chain.at(-1)?.to !== candidate) problems.push(`the chain from ${testFile} does not end at ${candidate}`);
  chain.forEach((edge, index) => {
    if (index > 0 && chain[index - 1]?.to !== edge.from) problems.push(`the chain from ${testFile} to ${candidate} is not contiguous`);
    if (safeRepoPath(edge.from) === null || safeRepoPath(edge.to) === null) problems.push(`an import edge of ${candidate} has an unsafe path`);
    if (edge.ambiguousWith.includes(edge.to)) problems.push(`an import edge of ${candidate} lists its own target as an alternative`);
  });
  return problems;
}

/**
 * Checks a localization's internal consistency against the failure it belongs to. This is separate from checking log evidence:
 * it never looks at what the model said. It confirms that every test file is backed by a log line that names it, that every
 * candidate is a file this change really changed, that each chain of imports is unbroken from a failing test to the candidate,
 * and that the stated relationship and `confirmed` flag follow from the chain. It cannot re-read the repository (verification
 * is offline), so the imports themselves were verified when they were read, and each edge records the blob they were read from.
 * An empty list means consistent.
 */
export function findLocalizationProblems(failure: FailedCiRun, localization: Localization): string[] {
  const problems: string[] = [];
  if (localization.commitSha !== failure.commit.sha) problems.push("the localization was made for a different commit than the failing one");

  const changed = new Set(failure.changedFiles.map(normalizePath));
  const tests = new Map(localization.failingTests.map((test) => [test.path, test]));
  for (const test of localization.failingTests) {
    if (safeRepoPath(test.path) === null) problems.push(`failing test path "${test.path.slice(0, 80)}" is not a safe repository path`);
    if (test.evidence.length === 0) problems.push(`failing test ${test.path} cites no log line`);
    for (const item of test.evidence) {
      const actual = failure.failedJob.log[item.line - 1];
      if (actual === undefined || !normalizePath(cleanLogLine(actual)).includes(test.path)) {
        problems.push(`log line ${item.line} does not name failing test ${test.path}`);
      } else if (normalizeText(cleanLogLine(actual)) !== normalizeText(item.text)) {
        problems.push(`the text cited for log line ${item.line} does not match the log`);
      }
    }
  }

  const seen = new Set<string>();
  for (const candidate of localization.candidates) {
    if (seen.has(candidate.path)) problems.push(`candidate ${candidate.path} is listed twice`);
    seen.add(candidate.path);
    if (safeRepoPath(candidate.path) === null || !changed.has(candidate.path)) problems.push(`candidate ${candidate.path.slice(0, 80)} is not a file changed by this change`);
    else if (!isCandidatePath(candidate.path)) problems.push(`candidate ${candidate.path} is not an implementation file`);
    if (candidate.links.length === 0) problems.push(`candidate ${candidate.path} has no import link`);
    const kinds: Relationship[] = [];
    for (const link of candidate.links) {
      if (tests.get(link.testFile)?.read !== "read") problems.push(`candidate ${candidate.path} is linked from ${link.testFile}, which is not a failing test that was read`);
      problems.push(...chainProblems(link.chain, link.testFile, candidate.path));
      kinds.push(link.chain.some((edge) => edge.ambiguousWith.length > 0) ? "ambiguous_import" : link.chain.length === 1 ? "direct_import" : "indirect_import");
    }
    const best = (["direct_import", "indirect_import", "ambiguous_import"] as const).find((kind) => kinds.includes(kind));
    if (best !== candidate.relationship) problems.push(`candidate ${candidate.path} is ${candidate.relationship} but its imports show ${best ?? "no relationship"}`);
    if (candidate.confirmed !== (candidate.relationship === "direct_import")) problems.push(`candidate ${candidate.path} has an inconsistent confirmed flag`);
  }

  if ((localization.status === "localized") !== (localization.candidates.length > 0)) problems.push("the status disagrees with the candidates");
  if (localization.status === "no_candidates" && !localization.failingTests.some((test) => test.read === "read")) problems.push("no candidates were found, yet no failing test was read");
  if ((localization.status === "unavailable" || localization.status === "not_applicable") && localization.candidates.length > 0) problems.push("an analysis that did not run lists candidates");
  return problems;
}

/** Files a failing test directly and unambiguously imports and the change modified: the only localized scope a repair may use. */
export function confirmedFiles(localization: Localization | undefined): string[] {
  return (localization?.candidates ?? []).filter((candidate) => candidate.confirmed).map((candidate) => candidate.path);
}

/** One sentence on what the localization means for the plan. It never describes an unconfirmed candidate as a finding. */
export function describeLocalizationEffect(localization: Localization | undefined, used: readonly string[]): string {
  if (localization === undefined) return "No failure localization was supplied; expected files rely on log evidence alone.";
  if (localization.status === "not_applicable") return `Test-to-source localization did not apply (${localization.detail ?? localization.reason ?? "not applicable"}).`;
  if (localization.status === "unavailable") {
    return `Test-to-source localization could not run (${localization.detail ?? localization.reason ?? "unavailable"}); this is not a finding that no file is related.`;
  }
  if (used.length > 0) {
    return `A failing test directly imports ${used.length === 1 ? "this changed file" : "these changed files"}, so ${used.length === 1 ? "it is" : "they are"} in scope: ${used.join(", ")}.`;
  }
  const unconfirmed = localization.candidates.filter((candidate) => !candidate.confirmed);
  if (unconfirmed.length > 0) {
    const list = unconfirmed.map((candidate) => `${candidate.path} (${candidate.relationship.replace("_", " ")})`).join(", ");
    return `Static analysis found only unconfirmed candidates: ${list}. They need a human to confirm them, so none is in scope.`;
  }
  return "Static analysis found no changed source file imported by a failing test.";
}
