import type { JsonValue } from "@future-agi/omega-core";
import { investigatorError } from "../errors.ts";
import type { Evidence, FailedCiRun, Investigation, RecommendedActionType, RiskLevel, FailureCategory } from "../types.ts";
import { findEvidenceProblems, normalizeText, presentLog } from "./log-view.ts";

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
  evidenceProblems.push(...findEvidenceProblems(failure, [], raw.suspectedFiles));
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
    suspectedFiles: [...new Set(raw.suspectedFiles)],
    recommendedAction: { type: action, detail: raw.recommendedAction.detail.trim() },
    repairRisk: raw.repairRisk,
    humanReviewRequired: raw.humanReviewRequired
  };
}
