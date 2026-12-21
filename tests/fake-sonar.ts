import type { FakeRoute, FakeRoutes } from "./fake-github.ts";
import { shaFor } from "./fake-github.ts";

/** A fake credential: the tests assert it never appears in a log, a checkpoint, a report or the terminal. */
export const SONAR_TEST_TOKEN = "sqp_TESTSONARTOKEN0123456789abcdef";
export const SONAR_PROJECT = "acme_widgets";
export const MAIN_SHA = "b".repeat(40);

export type SonarRouteSpec = {
  pullRequests?: unknown[];
  branches?: unknown[];
  gate?: FakeRoute;
  measures?: FakeRoute;
  issues?: FakeRoute;
};

export const pullRequestEntry = (key = "7", sha: string | null = shaFor(101), analysisDate: string | null = "2026-12-19T10:06:00+0000"): Record<string, unknown> => ({
  key,
  title: "Add bulk discount",
  branch: "feature/discount",
  base: "main",
  ...(analysisDate === null ? {} : { analysisDate }),
  ...(sha === null ? {} : { commit: { sha } })
});

export const branchEntry = (name = "main", isMain = true, sha: string | null = MAIN_SHA, analysisDate: string | null = "2026-12-18T09:00:00+0000"): Record<string, unknown> => ({
  name,
  isMain,
  type: isMain ? "LONG" : "SHORT",
  ...(analysisDate === null ? {} : { analysisDate }),
  ...(sha === null ? {} : { commit: { sha } })
});

export const gateReply = (status: string, conditions: unknown[] = []): FakeRoute => ({ json: { projectStatus: { status, conditions, ignoredConditions: false } } });

export const failingCondition = { status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "42.5" };

export const issueEntry = (key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  key,
  rule: "typescript:S1234",
  severity: "MAJOR",
  type: "CODE_SMELL",
  issueStatus: "OPEN",
  component: `${SONAR_PROJECT}:src/cart/total.ts`,
  project: SONAR_PROJECT,
  line: 17,
  message: "Remove this unused variable.",
  ...overrides
});

export const issuesReply = (issues: unknown[], total = issues.length): FakeRoute => ({
  json: {
    paging: { pageIndex: 1, pageSize: 100, total },
    issues,
    components: [{ key: `${SONAR_PROJECT}:src/cart/total.ts`, path: "src/cart/total.ts", qualifier: "FIL" }]
  }
});

export const measuresReply = (measures: unknown[]): FakeRoute => ({ json: { component: { key: SONAR_PROJECT, qualifier: "TRK", measures } } });

/** The routes of a fake SonarQube Cloud (Web API v1). Unlisted paths answer 404, as SonarQube does for an unknown project. */
export function sonarRoutes(spec: SonarRouteSpec = {}): FakeRoutes {
  return {
    "/api/project_pull_requests/list": { json: { pullRequests: spec.pullRequests ?? [pullRequestEntry()] } },
    "/api/project_branches/list": { json: { branches: spec.branches ?? [branchEntry()] } },
    "/api/qualitygates/project_status": spec.gate ?? gateReply("OK"),
    "/api/measures/component": spec.measures ?? measuresReply([{ metric: "new_bugs", period: { index: 1, value: "0" } }, { metric: "bugs", value: "2" }]),
    "/api/issues/search": spec.issues ?? issuesReply([])
  };
}
