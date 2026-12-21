import type { JsonValue } from "@future-agi/omega-core";
import { investigatorError } from "../errors.ts";
import type { Evidence, FailedCiRun, Investigation, RecommendedActionType, RiskLevel, FailureCategory } from "../types.ts";
import { findEvidenceProblems, normalizeText, partitionSuspectedFiles, presentLog } from "./log-view.ts";
import { cleanText } from "../../sonar/sanitize.ts";

const MAX_HINTS = 10;
const MAX_HINT_CHARS = 200;

export type Diagnosis = Omit<Investigation, "provenance">;

// The schema already guaranteed these shapes; this type only describes them.
type RawDiagnosis = {
  category: FailureCategory;
  confidence: number;
  rootCause: string;
  evidence: { line: number; quote: string }[];
  suspectedFiles: string[];
  recommendedAction: { type: RecommendedActionType; detail: string };
  repairRisk: RiskLevel;
  humanReviewRequired: boolean;
};

/**
 * Checks what a JSON Schema cannot: that every claim is backed by the log the model was shown, and that the fields
 * agree with each other. A reply that fails is rejected as a whole. Nothing is repaired, filled in or guessed.
 */
export function validateDiagnosis(json: JsonValue, failure: FailedCiRun): Diagnosis {
  const raw = json as unknown as RawDiagnosis;
  const shown = new Map(presentLog(failure.failedJob.log).lines.map((entry) => [entry.line, entry.text]));

  const evidenceProblems: string[] = [];
  const seen = new Set<number>();
  const evidence: Evidence[] = [];
  for (const item of raw.evidence) {
    const actual = shown.get(item.line);
    if (actual === undefined) {
      evidenceProblems.push(`evidence line ${item.line} is not one of the supplied log lines`);
    } else if (!normalizeText(actual).includes(normalizeText(item.quote))) {
      evidenceProblems.push(`the quote for line ${item.line} does not appear in that line`);
    } else if (!seen.has(item.line)) {
      seen.add(item.line);
      // Keep the real log text, not the model's rendering of it.
      evidence.push({ line: item.line, text: actual });
    }
  }
  evidenceProblems.push(...findEvidenceProblems(failure, [], []));
  // A file the log never prints (typically the source file a failing test imports) cannot be log evidence. It is a hint the model
  // may be right about, so the diagnosis is kept, but the claim is quarantined: it is never scope, never evidence, and is shown to
  // a human as unverified. Redline finds the test-to-source relationship itself, from the repository's imports.
  const { supported, unsupported } = partitionSuspectedFiles(failure, raw.suspectedFiles);
  const unverified = [...new Set(unsupported.map((file) => cleanText(file, MAX_HINT_CHARS)).filter((file) => file !== ""))].slice(0, MAX_HINTS);
  if (raw.category !== "unknown" && evidence.length === 0 && evidenceProblems.length === 0) {
    evidenceProblems.push(`a ${raw.category} diagnosis needs at least one cited log line`);
  }
  if (evidenceProblems.length > 0) throw investigatorError("INVESTIGATOR_INVALID_EVIDENCE", evidenceProblems.join("; "));

  const action = raw.recommendedAction.type;
  const inconsistencies: string[] = [];
  if (raw.category === "unknown") {
    if (!raw.humanReviewRequired) inconsistencies.push("an unknown failure must require human review");
    if (action === "attempt_repair" || action === "report_infrastructure") {
      inconsistencies.push(`an unknown failure cannot recommend ${action}`);
    }
  }
  if (raw.category === "infrastructure" && action === "attempt_repair") {
    inconsistencies.push("an infrastructure failure cannot recommend a code repair");
  }
  if (action === "report_infrastructure" && raw.category !== "infrastructure") {
    inconsistencies.push(`report_infrastructure contradicts the ${raw.category} category`);
  }
  if (inconsistencies.length > 0) throw investigatorError("INVESTIGATOR_UNSUPPORTED_RESPONSE", inconsistencies.join("; "));

  return {
    category: raw.category,
    confidence: raw.confidence,
    rootCause: raw.rootCause.trim(),
    evidence,
    suspectedFiles: [...new Set(supported)],
    unverifiedSuspectedFiles: unverified,
    recommendedAction: { type: action, detail: raw.recommendedAction.detail.trim() },
    repairRisk: raw.repairRisk,
    humanReviewRequired: raw.humanReviewRequired
  };
}
