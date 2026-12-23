/** Sanitized, presentation-ready evidence. Missing values remain explicitly unavailable. */
export type DigestMetric = { label: string; value: string; detail: string };
export type DigestTimelineEvent = {
  timestamp: string | null;
  title: string;
  detail: string;
  source: "real" | "fixture" | "unknown";
  tone: "good" | "warn" | "bad" | "neutral";
};
export type DigestSection = { heading: string; lines: string[] };
export type DigestIncident = {
  id: string;
  source: "real" | "fixture" | "unknown";
  status: string;
  tone: "good" | "warn" | "bad" | "neutral";
  repository: string | null;
  prNumber: number | null;
  prUrl: string | null;
  workflowRunId: number | null;
  workflowUrl: string | null;
  job: string | null;
  jobId: number | null;
  failedStep: string | null;
  sections: DigestSection[];
};
export type NightDigest = {
  session: { start: string | null; end: string | null; duration: string; status: string; note: string };
  metrics: DigestMetric[];
  outcomes: DigestMetric[];
  timeline: DigestTimelineEvent[];
  incidents: DigestIncident[];
  recovery: string[];
  attention: string[];
  warnings: string[];
};
