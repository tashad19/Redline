import { StageError, type StageErrorCode } from "./errors.ts";
import {
  ACTION_TYPES,
  CATEGORIES,
  RISK_LEVELS,
  type ChangedFilesSource,
  type Evidence,
  type ExpectedFileBasis,
  type FailedCiRun,
  type FailureInput,
  type FailureSource,
  type Investigation,
  type PlanAction,
  type PullRequestInfo,
  type RepairPlan,
  type VerificationResult
} from "./types.ts";
import {
  SONAR_COMMIT_MATCHES,
  SONAR_ERROR_CODES,
  SONAR_GATE_STATUSES,
  SONAR_SCOPES,
  SONAR_STATUSES,
  type SonarIntelligence,
  type SonarSection
} from "../sonar/types.ts";
import {
  IMPORT_FORMS,
  LOCALIZATION_REASONS,
  LOCALIZATION_STATUSES,
  OTHER_ROLES,
  TEST_READ_STATES,
  type ImportEdge,
  type Localization,
  type LogLine
} from "../localize/types.ts";

const EXPECTED_FILE_BASES: readonly ExpectedFileBasis[] = ["log", "test_import"];
const ACTIONS: readonly PlanAction[] = ["attempt_fix", "report_only", "escalate"];
const CHANGED_FILES_SOURCES: readonly ChangedFilesSource[] = ["pull_request", "commit", "unavailable"];
/** owner/repository as GitHub allows it; also keeps a value from ever shaping a URL path. */
export const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

type Obj = Record<string, unknown>;

class Reader {
  readonly #stage: string;
  readonly #code: StageErrorCode;

  constructor(stage: string, code: StageErrorCode) {
    this.#stage = stage;
    this.#code = code;
  }

  bad(path: string, expected: string): never {
    throw new StageError(this.#stage, this.#code, `${path} must be ${expected}`);
  }

  obj(value: unknown, path: string): Obj {
    if (typeof value !== "object" || value === null || Array.isArray(value)) this.bad(path, "an object");
    return value as Obj;
  }

  arr(value: unknown, path: string): unknown[] {
    if (!Array.isArray(value)) this.bad(path, "an array");
    return value;
  }

  str(value: unknown, path: string): string {
    if (typeof value !== "string" || value.trim() === "") this.bad(path, "a non-empty string");
    return value;
  }

  num(value: unknown, path: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) this.bad(path, "a finite number");
    return value;
  }

  bool(value: unknown, path: string): boolean {
    if (typeof value !== "boolean") this.bad(path, "a boolean");
    return value;
  }

  oneOf<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
    if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
      this.bad(path, `one of ${allowed.join(", ")}`);
    }
    return value as T;
  }

  strings(value: unknown, path: string, allowEmpty = true): string[] {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) this.bad(path, "an array of strings");
    if (!allowEmpty && value.length === 0) this.bad(path, "a non-empty array");
    return value as string[];
  }

  nullableStr(value: unknown, path: string): string | null {
    return value === null ? null : this.str(value, path);
  }

  nullableNum(value: unknown, path: string): number | null {
    return value === null ? null : this.num(value, path);
  }

  count(value: unknown, path: string): number {
    const n = this.num(value, path);
    if (!Number.isInteger(n) || n < 0) this.bad(path, "a non-negative integer");
    return n;
  }

  evidence(value: unknown, path: string): Evidence[] {
    if (!Array.isArray(value)) this.bad(path, "an array of evidence entries");
    return value.map((entry, index) => {
      const item = this.obj(entry, `${path}[${index}]`);
      return { line: this.num(item.line, `${path}[${index}].line`), text: this.str(item.text, `${path}[${index}].text`) };
    });
  }
}

function readPullRequest(r: Reader, value: unknown, path: string): PullRequestInfo {
  const pr = r.obj(value, path);
  return {
    number: r.num(pr.number, `${path}.number`),
    title: r.str(pr.title, `${path}.title`),
    headSha: r.str(pr.headSha, `${path}.headSha`),
    author: r.str(pr.author, `${path}.author`),
    url: r.str(pr.url, `${path}.url`)
  };
}

function readSource(r: Reader, value: unknown): FailureSource {
  const source = r.obj(value, "failure.source");
  if (source.kind === "github-api") {
    return { kind: "github-api", apiUrl: r.str(source.apiUrl, "failure.source.apiUrl"), fetchedAt: r.str(source.fetchedAt, "failure.source.fetchedAt") };
  }
  if (source.kind === "fixture") return { kind: "fixture", description: r.str(source.description, "failure.source.description") };
  return r.bad("failure.source.kind", "fixture or github-api");
}

/**
 * Validates a failed-CI payload. `code` says whether it came from a fixture file or from an upstream stage.
 * Schema 1 (the original sample fixture, and checkpoints written before GitHub support) is upgraded to schema 2:
 * it always described a fixture, with a pull request and a known step and command.
 */
export function parseFailedCiRun(stage: string, value: unknown, code: StageErrorCode = "INVALID_STAGE_INPUT"): FailedCiRun {
  const r = new Reader(stage, code);
  const root = r.obj(value, "failure");
  const wf = r.obj(root.workflow, "failure.workflow");
  const job = r.obj(root.failedJob, "failure.failedJob");
  const workflow = {
    name: r.str(wf.name, "failure.workflow.name"),
    runId: r.num(wf.runId, "failure.workflow.runId"),
    runUrl: r.str(wf.runUrl, "failure.workflow.runUrl"),
    attempt: r.num(wf.attempt, "failure.workflow.attempt"),
    conclusion: r.str(wf.conclusion, "failure.workflow.conclusion")
  };

  if (root.schemaVersion === 1) {
    const pullRequest = readPullRequest(r, root.pullRequest, "failure.pullRequest");
    return {
      schemaVersion: 2,
      source: { kind: "fixture", description: r.str(root.source, "failure.source") },
      repository: r.str(root.repository, "failure.repository"),
      commit: { sha: pullRequest.headSha, branch: null },
      pullRequest,
      workflow: { ...workflow, event: null },
      failedJob: {
        id: null,
        name: r.str(job.name, "failure.failedJob.name"),
        failedStep: r.str(job.failedStep, "failure.failedJob.failedStep"),
        command: r.str(job.command, "failure.failedJob.command"),
        otherFailedJobs: [],
        logLinesNotRetained: 0,
        log: r.strings(job.log, "failure.failedJob.log", false)
      },
      changedFiles: r.strings(root.changedFiles, "failure.changedFiles"),
      changedFilesSource: "pull_request"
    };
  }
  if (root.schemaVersion !== 2) r.bad("failure.schemaVersion", "1 or 2");

  const commit = r.obj(root.commit, "failure.commit");
  return {
    schemaVersion: 2,
    source: readSource(r, root.source),
    repository: r.str(root.repository, "failure.repository"),
    commit: { sha: r.str(commit.sha, "failure.commit.sha"), branch: r.nullableStr(commit.branch, "failure.commit.branch") },
    pullRequest: root.pullRequest === null ? null : readPullRequest(r, root.pullRequest, "failure.pullRequest"),
    workflow: { ...workflow, event: r.nullableStr(wf.event, "failure.workflow.event") },
    failedJob: {
      id: r.nullableNum(job.id, "failure.failedJob.id"),
      name: r.str(job.name, "failure.failedJob.name"),
      failedStep: r.nullableStr(job.failedStep, "failure.failedJob.failedStep"),
      command: r.nullableStr(job.command, "failure.failedJob.command"),
      otherFailedJobs: r.strings(job.otherFailedJobs, "failure.failedJob.otherFailedJobs"),
      logLinesNotRetained: r.count(job.logLinesNotRetained, "failure.failedJob.logLinesNotRetained"),
      log: r.strings(job.log, "failure.failedJob.log", false)
    },
    changedFiles: r.strings(root.changedFiles, "failure.changedFiles"),
    changedFilesSource: r.oneOf(root.changedFilesSource, CHANGED_FILES_SOURCES, "failure.changedFilesSource")
  };
}

/** Validates what the `load_failure` stage was asked to load (workflow input, which is also stored in checkpoints). */
export function parseFailureInput(stage: string, value: unknown): FailureInput {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "source");
  if (root.kind === "fixture") return { kind: "fixture", fixturePath: r.str(root.fixturePath, "source.fixturePath") };
  if (root.kind !== "github") return r.bad("source.kind", "fixture or github");
  const repository = r.str(root.repository, "source.repository");
  if (!REPOSITORY_PATTERN.test(repository)) r.bad("source.repository", "an owner/repository name");
  const runId = r.num(root.runId, "source.runId");
  const attempt = r.num(root.attempt, "source.attempt");
  if (!Number.isSafeInteger(runId) || runId <= 0) r.bad("source.runId", "a positive integer");
  if (!Number.isSafeInteger(attempt) || attempt <= 0) r.bad("source.attempt", "a positive integer");
  return { kind: "github", repository, runId, attempt };
}

export function parseInvestigation(stage: string, value: unknown): Investigation {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "investigation");
  const action = r.obj(root.recommendedAction, "investigation.recommendedAction");
  const provenance = r.obj(root.provenance, "investigation.provenance");
  const confidence = r.num(root.confidence, "investigation.confidence");
  if (confidence < 0 || confidence > 1) r.bad("investigation.confidence", "between 0 and 1");
  const tokens = provenance.totalTokens;
  return {
    category: r.oneOf(root.category, CATEGORIES, "investigation.category"),
    confidence,
    rootCause: r.str(root.rootCause, "investigation.rootCause"),
    evidence: r.evidence(root.evidence, "investigation.evidence"),
    suspectedFiles: r.strings(root.suspectedFiles, "investigation.suspectedFiles"),
    // A diagnosis checkpointed before unverified hints were kept has none.
    unverifiedSuspectedFiles: root.unverifiedSuspectedFiles === undefined ? [] : r.strings(root.unverifiedSuspectedFiles, "investigation.unverifiedSuspectedFiles"),
    recommendedAction: {
      type: r.oneOf(action.type, ACTION_TYPES, "investigation.recommendedAction.type"),
      detail: r.str(action.detail, "investigation.recommendedAction.detail")
    },
    repairRisk: r.oneOf(root.repairRisk, RISK_LEVELS, "investigation.repairRisk"),
    humanReviewRequired: r.bool(root.humanReviewRequired, "investigation.humanReviewRequired"),
    provenance: {
      agent: r.oneOf(provenance.agent, ["failure-investigator"] as const, "investigation.provenance.agent"),
      provider: r.str(provenance.provider, "investigation.provenance.provider"),
      providerKind: r.oneOf(provenance.providerKind, ["live", "scripted"] as const, "investigation.provenance.providerKind"),
      // Fields added after the first checkpoints were written default to null: an old checkpoint never knew them.
      model: optionalNullable(provenance.model, (value) => r.str(value, "investigation.provenance.model")),
      modelCalls: r.num(provenance.modelCalls, "investigation.provenance.modelCalls"),
      repairs: r.num(provenance.repairs, "investigation.provenance.repairs"),
      inputTokens: optionalNullable(provenance.inputTokens, (value) => r.count(value, "investigation.provenance.inputTokens")),
      outputTokens: optionalNullable(provenance.outputTokens, (value) => r.count(value, "investigation.provenance.outputTokens")),
      totalTokens: tokens === null ? null : r.num(tokens, "investigation.provenance.totalTokens"),
      providerRequests: optionalNullable(provenance.providerRequests, (value) => r.count(value, "investigation.provenance.providerRequests")),
      failedProviderRequests: optionalNullable(provenance.failedProviderRequests, (value) => r.count(value, "investigation.provenance.failedProviderRequests")),
      providerRetries: optionalNullable(provenance.providerRetries, (value) => r.count(value, "investigation.provenance.providerRetries")),
      modelLatencyMs: optionalNullable(provenance.modelLatencyMs, (value) => r.count(value, "investigation.provenance.modelLatencyMs")),
      firstByteMs: optionalNullable(provenance.firstByteMs, (value) => r.count(value, "investigation.provenance.firstByteMs")),
      durationMs: r.num(provenance.durationMs, "investigation.provenance.durationMs")
    }
  };
}

function optionalNullable<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === undefined || value === null ? null : read(value);
}

export function parseRepairPlan(stage: string, value: unknown): RepairPlan {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "plan");
  const expectedFiles = r.strings(root.expectedFiles, "plan.expectedFiles");
  return {
    category: r.oneOf(root.category, CATEGORIES, "plan.category"),
    action: r.oneOf(root.action, ACTIONS, "plan.action"),
    risk: r.oneOf(root.risk, RISK_LEVELS, "plan.risk"),
    humanReviewRequired: r.bool(root.humanReviewRequired, "plan.humanReviewRequired"),
    policyRule: r.str(root.policyRule, "plan.policyRule"),
    summary: r.str(root.summary, "plan.summary"),
    suspectedRootCause: r.str(root.suspectedRootCause, "plan.suspectedRootCause"),
    expectedFiles,
    evidence: r.evidence(root.evidence, "plan.evidence"),
    safetyRationale: r.str(root.safetyRationale, "plan.safetyRationale"),
    requiredVerification: r.strings(root.requiredVerification, "plan.requiredVerification"),
    // A plan checkpointed before SonarQube support has no notes.
    sonarNotes: root.sonarNotes === undefined ? [] : r.strings(root.sonarNotes, "plan.sonarNotes"),
    // A plan checkpointed before localization existed named its files from log evidence alone.
    expectedFileBasis:
      root.expectedFileBasis === undefined
        ? expectedFiles.map((path) => ({ path, bases: ["log" as const] }))
        : r.arr(root.expectedFileBasis, "plan.expectedFileBasis").map((entry, index) => {
            const item = r.obj(entry, `plan.expectedFileBasis[${index}]`);
            const bases = r.arr(item.bases, `plan.expectedFileBasis[${index}].bases`).map((basis) => r.oneOf(basis, EXPECTED_FILE_BASES, `plan.expectedFileBasis[${index}].bases`));
            return { path: r.str(item.path, `plan.expectedFileBasis[${index}].path`), bases };
          }),
    localizationNotes: root.localizationNotes === undefined ? [] : r.strings(root.localizationNotes, "plan.localizationNotes")
  };
}

const sectionOf = <T>(r: Reader, value: unknown, path: string, read: (data: unknown) => T): SonarSection<T> | null => {
  if (value === null) return null;
  const section = r.obj(value, path);
  if (section.state === "available") return { state: "available", data: read(section.data) };
  if (section.state === "unavailable") {
    return { state: "unavailable", code: r.oneOf(section.code, SONAR_ERROR_CODES, `${path}.code`), reason: r.str(section.reason, `${path}.reason`) };
  }
  return r.bad(`${path}.state`, "available or unavailable");
};

/**
 * Validates SonarQube data from a checkpoint. It also refuses an impossible combination, such as `available` without the data
 * that would make it available, so a damaged checkpoint can never turn missing information into a finding or a pass.
 */
export function parseSonarIntelligence(stage: string, value: unknown): SonarIntelligence {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "sonar");
  if (root.schemaVersion !== 1) r.bad("sonar.schemaVersion", "1");
  const subject = r.obj(root.subject, "sonar.subject");
  const analysisRaw = root.analysis === null ? null : r.obj(root.analysis, "sonar.analysis");
  const nullableCode = root.reasonCode === null ? null : r.oneOf(root.reasonCode, SONAR_ERROR_CODES, "sonar.reasonCode");

  const sonar: SonarIntelligence = {
    schemaVersion: 1,
    status: r.oneOf(root.status, SONAR_STATUSES, "sonar.status"),
    reasonCode: nullableCode,
    reason: r.nullableStr(root.reason, "sonar.reason"),
    host: r.nullableStr(root.host, "sonar.host"),
    projectKey: r.nullableStr(root.projectKey, "sonar.projectKey"),
    fetchedAt: r.nullableStr(root.fetchedAt, "sonar.fetchedAt"),
    subject: {
      pullRequest: r.nullableNum(subject.pullRequest, "sonar.subject.pullRequest"),
      branch: r.nullableStr(subject.branch, "sonar.subject.branch"),
      commitSha: r.str(subject.commitSha, "sonar.subject.commitSha")
    },
    analysis:
      analysisRaw === null
        ? null
        : {
            scope: r.oneOf(analysisRaw.scope, SONAR_SCOPES, "sonar.analysis.scope"),
            pullRequest: r.nullableStr(analysisRaw.pullRequest, "sonar.analysis.pullRequest"),
            branch: r.nullableStr(analysisRaw.branch, "sonar.analysis.branch"),
            analysisDate: r.nullableStr(analysisRaw.analysisDate, "sonar.analysis.analysisDate"),
            commitSha: r.nullableStr(analysisRaw.commitSha, "sonar.analysis.commitSha"),
            commitMatch: r.oneOf(analysisRaw.commitMatch, SONAR_COMMIT_MATCHES, "sonar.analysis.commitMatch"),
            note: r.str(analysisRaw.note, "sonar.analysis.note")
          },
    qualityGate: sectionOf(r, root.qualityGate, "sonar.qualityGate", (data) => {
      const gate = r.obj(data, "sonar.qualityGate.data");
      return {
        status: r.oneOf(gate.status, SONAR_GATE_STATUSES, "sonar.qualityGate.data.status"),
        conditions: r.arr(gate.conditions, "sonar.qualityGate.data.conditions").map((entry, index) => {
          const path = `sonar.qualityGate.data.conditions[${index}]`;
          const condition = r.obj(entry, path);
          return {
            metric: r.str(condition.metric, `${path}.metric`),
            status: r.str(condition.status, `${path}.status`),
            comparator: r.nullableStr(condition.comparator, `${path}.comparator`),
            threshold: r.nullableStr(condition.threshold, `${path}.threshold`),
            actual: r.nullableStr(condition.actual, `${path}.actual`)
          };
        })
      };
    }),
    metrics: sectionOf(r, root.metrics, "sonar.metrics", (data) =>
      r.arr(data, "sonar.metrics.data").map((entry, index) => {
        const metric = r.obj(entry, `sonar.metrics.data[${index}]`);
        return { key: r.str(metric.key, `sonar.metrics.data[${index}].key`), value: r.nullableStr(metric.value, `sonar.metrics.data[${index}].value`) };
      })
    ),
    issues: sectionOf(r, root.issues, "sonar.issues", (data) => {
      const issues = r.obj(data, "sonar.issues.data");
      return {
        query: r.oneOf(issues.query, ["all_open", "changed_files"] as const, "sonar.issues.data.query"),
        total: r.count(issues.total, "sonar.issues.data.total"),
        truncated: r.bool(issues.truncated, "sonar.issues.data.truncated"),
        items: r.arr(issues.items, "sonar.issues.data.items").map((entry, index) => {
          const path = `sonar.issues.data.items[${index}]`;
          const issue = r.obj(entry, path);
          return {
            key: r.str(issue.key, `${path}.key`),
            rule: r.nullableStr(issue.rule, `${path}.rule`),
            type: r.nullableStr(issue.type, `${path}.type`),
            severity: r.nullableStr(issue.severity, `${path}.severity`),
            status: r.nullableStr(issue.status, `${path}.status`),
            path: r.nullableStr(issue.path, `${path}.path`),
            line: r.nullableNum(issue.line, `${path}.line`),
            message: typeof issue.message === "string" ? issue.message : r.bad(`${path}.message`, "a string"),
            inChangedFile: r.bool(issue.inChangedFile, `${path}.inChangedFile`)
          };
        })
      };
    })
  };

  const sections = [sonar.qualityGate, sonar.metrics, sonar.issues];
  const present = sections.filter((section) => section !== null);
  const missing = present.filter((section) => section.state === "unavailable").length;
  const consistent =
    sonar.status === "available"
      ? sonar.analysis !== null && present.length === 3 && missing === 0
      : sonar.status === "partial"
        ? sonar.analysis !== null && present.length === 3 && missing > 0 && missing < 3
        : sonar.status === "unavailable"
          ? sonar.reasonCode !== null && (present.length === 0 || (sonar.analysis !== null && present.length === 3 && missing === 3))
          : sonar.analysis === null && present.length === 0 && sonar.reasonCode !== null;
  if (!consistent) r.bad("sonar", `consistent: status ${sonar.status} does not match the analysis and sections present`);
  return sonar;
}

export function parseVerification(stage: string, value: unknown): VerificationResult {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "verification");
  const checks = r.arr(root.checks, "verification.checks");
  if (root.codeModified !== false) r.bad("verification.codeModified", "false");
  return {
    status: r.oneOf(root.status, ["passed", "failed"] as const, "verification.status"),
    mode: "plan-dry-run",
    codeModified: false,
    note: r.str(root.note, "verification.note"),
    checks: checks.map((check, index) => {
      const item = r.obj(check, `verification.checks[${index}]`);
      return {
        name: r.str(item.name, `verification.checks[${index}].name`),
        passed: r.bool(item.passed, `verification.checks[${index}].passed`),
        detail: r.str(item.detail, `verification.checks[${index}].detail`)
      };
    })
  };
}

function readLogLines(r: Reader, value: unknown, path: string): LogLine[] {
  return r.arr(value, path).map((entry, index) => {
    const item = r.obj(entry, `${path}[${index}]`);
    return { line: r.count(item.line, `${path}[${index}].line`), text: r.str(item.text, `${path}[${index}].text`) };
  });
}

function readEdge(r: Reader, value: unknown, path: string): ImportEdge {
  const edge = r.obj(value, path);
  return {
    from: r.str(edge.from, `${path}.from`),
    to: r.str(edge.to, `${path}.to`),
    specifier: r.str(edge.specifier, `${path}.specifier`),
    form: r.oneOf(edge.form, IMPORT_FORMS, `${path}.form`),
    line: r.count(edge.line, `${path}.line`),
    blobSha: r.nullableStr(edge.blobSha, `${path}.blobSha`),
    ambiguousWith: r.strings(edge.ambiguousWith, `${path}.ambiguousWith`)
  };
}

/**
 * Validates localization data from a checkpoint (its shape only; `findLocalizationProblems` checks it against the failure).
 * Whether a relationship is confirmed is never read from the data alone: the verifier recomputes it from the import chain.
 */
export function parseLocalization(stage: string, value: unknown): Localization {
  const r = new Reader(stage, "INVALID_STAGE_INPUT");
  const root = r.obj(value, "localization");
  if (root.schemaVersion !== 1) r.bad("localization.schemaVersion", "1");
  const limits = r.obj(root.limits, "localization.limits");
  return {
    schemaVersion: 1,
    status: r.oneOf(root.status, LOCALIZATION_STATUSES, "localization.status"),
    reason: root.reason === null ? null : r.oneOf(root.reason, LOCALIZATION_REASONS, "localization.reason"),
    detail: r.nullableStr(root.detail, "localization.detail"),
    commitSha: r.str(root.commitSha, "localization.commitSha"),
    failingTests: r.arr(root.failingTests, "localization.failingTests").map((entry, index) => {
      const path = `localization.failingTests[${index}]`;
      const test = r.obj(entry, path);
      return { path: r.str(test.path, `${path}.path`), evidence: readLogLines(r, test.evidence, `${path}.evidence`), read: r.oneOf(test.read, TEST_READ_STATES, `${path}.read`) };
    }),
    candidates: r.arr(root.candidates, "localization.candidates").map((entry, index) => {
      const path = `localization.candidates[${index}]`;
      const candidate = r.obj(entry, path);
      return {
        path: r.str(candidate.path, `${path}.path`),
        relationship: r.oneOf(candidate.relationship, ["direct_import", "indirect_import", "ambiguous_import"] as const, `${path}.relationship`),
        confirmed: r.bool(candidate.confirmed, `${path}.confirmed`),
        links: r.arr(candidate.links, `${path}.links`).map((linkValue, linkIndex) => {
          const link = r.obj(linkValue, `${path}.links[${linkIndex}]`);
          return {
            testFile: r.str(link.testFile, `${path}.links[${linkIndex}].testFile`),
            chain: r.arr(link.chain, `${path}.links[${linkIndex}].chain`).map((edge, edgeIndex) => readEdge(r, edge, `${path}.links[${linkIndex}].chain[${edgeIndex}]`))
          };
        })
      };
    }),
    otherChangedFiles: r.arr(root.otherChangedFiles, "localization.otherChangedFiles").map((entry, index) => {
      const item = r.obj(entry, `localization.otherChangedFiles[${index}]`);
      return { path: r.str(item.path, `localization.otherChangedFiles[${index}].path`), role: r.oneOf(item.role, OTHER_ROLES, `localization.otherChangedFiles[${index}].role`) };
    }),
    unresolvedImports: r.arr(root.unresolvedImports, "localization.unresolvedImports").map((entry, index) => {
      const item = r.obj(entry, `localization.unresolvedImports[${index}]`);
      return {
        from: r.str(item.from, `localization.unresolvedImports[${index}].from`),
        specifier: r.str(item.specifier, `localization.unresolvedImports[${index}].specifier`),
        line: r.count(item.line, `localization.unresolvedImports[${index}].line`),
        reason: r.oneOf(item.reason, ["not_found", "outside_repository", "unsafe_path"] as const, `localization.unresolvedImports[${index}].reason`)
      };
    }),
    limits: {
      filesRead: r.count(limits.filesRead, "localization.limits.filesRead"),
      budgetExhausted: r.bool(limits.budgetExhausted, "localization.limits.budgetExhausted"),
      failingTestsOmitted: r.count(limits.failingTestsOmitted, "localization.limits.failingTestsOmitted"),
      nonRelativeImportsSkipped: r.count(limits.nonRelativeImportsSkipped, "localization.limits.nonRelativeImportsSkipped"),
      unreadableFiles: r.count(limits.unreadableFiles, "localization.limits.unreadableFiles")
    }
  };
}
