import { SonarApiError, type SonarClient } from "./client.ts";
import { cleanOrNull, cleanText } from "./sanitize.ts";
import { SONAR_GATE_STATUSES, type SonarCondition, type SonarGate, type SonarGateStatus, type SonarIssue, type SonarMetric } from "./types.ts";

/** Which analysis a request is about: a pull request by its number, or a branch by its name. */
export type SonarRef = { pullRequest: string } | { branch: string };

export type SonarPullRequest = { key: string; branch: string | null; analysisDate: string | null; commitSha: string | null };
export type SonarBranch = { name: string; isMain: boolean; analysisDate: string | null; commitSha: string | null };

export const MAX_ISSUES = 300;
const PAGE_SIZE = 100;
const MAX_CONDITIONS = 50;
const MAX_MESSAGE = 300;
const MAX_PATH = 300;

/** Metrics worth reading. `new_*` are the new-code figures a pull request analysis reports; the others describe the whole branch. */
export const METRIC_KEYS = [
  "bugs",
  "vulnerabilities",
  "code_smells",
  "security_hotspots",
  "coverage",
  "duplicated_lines_density",
  "new_bugs",
  "new_vulnerabilities",
  "new_code_smells",
  "new_security_hotspots",
  "new_coverage",
  "new_duplicated_lines_density"
] as const;

type Obj = Record<string, unknown>;

function bad(path: string, what: string): never {
  throw new SonarApiError("SONAR_BAD_RESPONSE", `SonarQube's answer for ${path} is not what the API documents: ${what}`, { retryable: false });
}

function obj(value: unknown, path: string, what: string): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) bad(path, `${what} is not an object`);
  return value as Obj;
}

function list(value: unknown, path: string, what: string): unknown[] {
  if (!Array.isArray(value)) bad(path, `${what} is not an array`);
  return value;
}

const text = (value: unknown, max: number): string | null => (typeof value === "string" || typeof value === "number" ? cleanOrNull(String(value), max) : null);

function refQuery(ref: SonarRef): Record<string, string> {
  return "pullRequest" in ref ? { pullRequest: ref.pullRequest } : { branch: ref.branch };
}

export async function listPullRequests(client: SonarClient, projectKey: string): Promise<SonarPullRequest[]> {
  const path = "/api/project_pull_requests/list";
  const body = obj(await client.getJson(path, { project: projectKey }), path, "the body");
  return list(body.pullRequests, path, "pullRequests").flatMap((entry) => {
    const pr = obj(entry, path, "a pull request");
    const key = text(pr.key, 40);
    return key === null
      ? []
      : [{ key, branch: text(pr.branch, 200), analysisDate: text(pr.analysisDate, 40), commitSha: text(obj(pr.commit ?? {}, path, "commit").sha, 64) }];
  });
}

export async function listBranches(client: SonarClient, projectKey: string): Promise<SonarBranch[]> {
  const path = "/api/project_branches/list";
  const body = obj(await client.getJson(path, { project: projectKey }), path, "the body");
  return list(body.branches, path, "branches").flatMap((entry) => {
    const branch = obj(entry, path, "a branch");
    const name = text(branch.name, 200);
    return name === null
      ? []
      : [{ name, isMain: branch.isMain === true, analysisDate: text(branch.analysisDate, 40), commitSha: text(obj(branch.commit ?? {}, path, "commit").sha, 64) }];
  });
}

/** A gate status SonarQube did not state (or stated in a way this code does not know) is an error, never defaulted to a pass. */
export async function getQualityGate(client: SonarClient, projectKey: string, ref: SonarRef): Promise<SonarGate> {
  const path = "/api/qualitygates/project_status";
  const body = obj(await client.getJson(path, { projectKey, ...refQuery(ref) }), path, "the body");
  const status = obj(body.projectStatus, path, "projectStatus");
  if (!(SONAR_GATE_STATUSES as readonly unknown[]).includes(status.status)) bad(path, "projectStatus.status is not OK, WARN, ERROR or NONE");
  const conditions: SonarCondition[] = list(status.conditions ?? [], path, "conditions")
    .slice(0, MAX_CONDITIONS)
    .map((entry) => {
      const condition = obj(entry, path, "a condition");
      return {
        metric: text(condition.metricKey, 100) ?? "unknown",
        status: text(condition.status, 20) ?? "unknown",
        comparator: text(condition.comparator, 10),
        threshold: text(condition.errorThreshold, 40),
        actual: text(condition.actualValue, 40)
      };
    });
  return { status: status.status as SonarGateStatus, conditions };
}

/** Every requested metric appears in the result; one SonarQube did not report has the value `null`. */
export async function getMetrics(client: SonarClient, projectKey: string, ref: SonarRef): Promise<SonarMetric[]> {
  const path = "/api/measures/component";
  const body = obj(await client.getJson(path, { component: projectKey, metricKeys: METRIC_KEYS.join(","), ...refQuery(ref) }), path, "the body");
  const component = obj(body.component, path, "component");
  const reported = new Map<string, string>();
  for (const entry of list(component.measures ?? [], path, "measures")) {
    const measure = obj(entry, path, "a measure");
    const key = text(measure.metric, 100);
    // A new-code measure keeps its value in `period` (current API) or `periods` (older servers).
    const period = (measure.period ?? (Array.isArray(measure.periods) ? measure.periods[0] : undefined)) as Obj | undefined;
    const value = text(measure.value ?? period?.value, 40);
    if (key !== null && value !== null) reported.set(key, value);
  }
  return METRIC_KEYS.map((key) => ({ key, value: reported.get(key) ?? null }));
}

export type IssueSearch = { items: SonarIssue[]; total: number; truncated: boolean };

/**
 * Open issues of one analysis, most severe first, up to `MAX_ISSUES`. `componentKeys` narrows the search to files.
 * `total` is SonarQube's own count, so a truncated list still says how many issues exist.
 */
export async function searchIssues(
  client: SonarClient,
  projectKey: string,
  ref: SonarRef,
  options: { componentKeys?: readonly string[]; changedFiles: ReadonlySet<string> }
): Promise<IssueSearch> {
  const path = "/api/issues/search";
  const items: SonarIssue[] = [];
  let total = 0;
  for (let page = 1; ; page += 1) {
    const body = obj(
      await client.getJson(path, {
        componentKeys: (options.componentKeys ?? [projectKey]).join(","),
        resolved: "false",
        s: "SEVERITY",
        asc: "false",
        p: page,
        ps: PAGE_SIZE,
        ...refQuery(ref)
      }),
      path,
      "the body"
    );
    const paging = obj(body.paging, path, "paging");
    if (typeof paging.total !== "number" || !Number.isInteger(paging.total) || paging.total < 0) bad(path, "paging.total is not a count");
    total = paging.total;

    const paths = new Map<string, string>();
    for (const entry of Array.isArray(body.components) ? body.components : []) {
      const component = obj(entry, path, "a component");
      const key = text(component.key, 400);
      const filePath = text(component.path, MAX_PATH);
      if (key !== null && filePath !== null) paths.set(key, filePath);
    }
    const issues = list(body.issues, path, "issues");
    for (const entry of issues) {
      const issue = obj(entry, path, "an issue");
      const key = text(issue.key, 100);
      const component = text(issue.component, 400);
      if (key === null || component === null) continue;
      // Without a `path`, fall back to the part of the component key after the project key.
      const filePath = paths.get(component) ?? (component.startsWith(`${projectKey}:`) ? cleanOrNull(component.slice(projectKey.length + 1), MAX_PATH) : null);
      const line = typeof issue.line === "number" && Number.isInteger(issue.line) && issue.line > 0 ? issue.line : null;
      items.push({
        key,
        rule: text(issue.rule, 200),
        type: text(issue.type, 40),
        severity: text(issue.severity, 40),
        status: text(issue.issueStatus ?? issue.status, 40),
        path: filePath,
        line,
        message: cleanText(issue.message, MAX_MESSAGE),
        inChangedFile: filePath !== null && options.changedFiles.has(filePath.replaceAll("\\", "/").replace(/^\.\//, ""))
      });
    }
    if (issues.length === 0 || page * PAGE_SIZE >= total || items.length >= MAX_ISSUES) break;
  }
  const kept = items.slice(0, MAX_ISSUES);
  return { items: kept, total, truncated: total > kept.length };
}
