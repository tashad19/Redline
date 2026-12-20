import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** A fake credential: the tests assert it never appears in a log, a checkpoint, a report or the terminal. */
export const TEST_TOKEN = "ghp_TESTTOKEN0123456789abcdefghijklmnop";
export const REPO = "acme/widgets";
export const BASE = `/repos/${REPO}`;
export const SIGNED_SECRET = "SIGNEDURLSECRET123";

export type FakeRequest = { method: string; path: string; query: URLSearchParams; headers: IncomingHttpHeaders; count: number };
export type FakeReply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string>; hang?: boolean };
export type FakeRoute = FakeReply | FakeReply[] | ((request: FakeRequest) => FakeReply);
export type FakeRoutes = Record<string, FakeRoute>;

export type FakeGitHub = {
  /** Base URL of the fake API, for GITHUB_API_URL. */
  url: string;
  requests: FakeRequest[];
  routes: FakeRoutes;
  hits(path: string): number;
  close(): Promise<void>;
};

/**
 * A loopback HTTP server that answers like api.github.com. Routes are exact paths; an array is a sequence of replies (the
 * last one repeats), and a function decides per request. Unknown paths answer 404, as GitHub does.
 */
export async function startFakeGitHub(routes: FakeRoutes = {}): Promise<FakeGitHub> {
  const requests: FakeRequest[] = [];
  const counts = new Map<string, number>();
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake.local");
    const count = (counts.get(url.pathname) ?? 0) + 1;
    counts.set(url.pathname, count);
    const request: FakeRequest = { method: req.method ?? "GET", path: url.pathname, query: url.searchParams, headers: req.headers, count };
    requests.push(request);

    const route = fake.routes[url.pathname];
    let reply: FakeReply = { status: 404, json: { message: "Not Found" } };
    if (typeof route === "function") reply = route(request);
    else if (Array.isArray(route)) reply = route[Math.min(count, route.length) - 1] ?? reply;
    else if (route !== undefined) reply = route;
    if (reply.hang) return; // never answers; the socket is closed when the server shuts down

    const headers: Record<string, string> = { ...(reply.headers ?? {}) };
    let body = "";
    if (reply.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(reply.json);
    } else if (reply.text !== undefined) {
      headers["content-type"] = "text/plain";
      body = reply.text;
    }
    res.writeHead(reply.status ?? 200, headers);
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const fake: FakeGitHub = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    routes: { ...routes },
    hits: (path) => requests.filter((request) => request.path === path).length,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
  return fake;
}

export const shaFor = (runId: number): string => String(runId).padStart(40, "a");
export const jobIdFor = (runId: number): number => runId + 4_000;

/** The failing job log of the sample fixture, with the timestamps GitHub puts on every line. */
export const LOG_LINES = [
  "##[group]Run npm run typecheck",
  "> widget-shop@2.4.0 typecheck",
  "> tsc --noEmit",
  "src/cart/total.ts(17,32): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
  "src/cart/total.ts(24,5): error TS2322: Type 'undefined' is not assignable to type 'number'.",
  "Found 2 errors in the same file, starting at: src/cart/total.ts:17",
  "##[error]Process completed with exit code 2."
];
export const stampedLog = (lines: readonly string[] = LOG_LINES): string =>
  lines.map((line, index) => `2026-12-19T10:00:${String(index % 60).padStart(2, "0")}.1234567Z ${line}`).join("\n") + "\n";

export type RunSpec = { runId: number; attempt?: number; event?: string; pullRequest?: number | null };

/** The routes of one failing workflow run attempt: the run, its jobs, the log (behind a redirect), the PR and its files. */
export function runRoutes(spec: RunSpec): FakeRoutes {
  const { runId, attempt = 1, event = "pull_request" } = spec;
  const pr = spec.pullRequest === undefined ? 7 : spec.pullRequest;
  const sha = shaFor(runId);
  const jobId = jobIdFor(runId);
  const runBase = `${BASE}/actions/runs/${runId}/attempts/${attempt}`;
  return {
    [runBase]: {
      json: {
        id: runId,
        run_attempt: attempt,
        name: "CI",
        status: "completed",
        conclusion: "failure",
        event,
        head_sha: sha,
        head_branch: "feature/discount",
        html_url: `https://github.com/${REPO}/actions/runs/${runId}`,
        created_at: "2026-12-19T10:00:00Z",
        pull_requests: pr === null ? [] : [{ number: pr }]
      }
    },
    [`${runBase}/jobs`]: {
      json: {
        total_count: 2,
        jobs: [
          { id: jobId - 1, name: "lint", conclusion: "success", completed_at: "2026-12-19T10:03:00Z", steps: [] },
          {
            id: jobId,
            name: "build",
            conclusion: "failure",
            completed_at: "2026-12-19T10:05:00Z",
            steps: [
              { name: "Set up job", conclusion: "success" },
              { name: "Type check", conclusion: "failure" }
            ]
          }
        ]
      }
    },
    [`${BASE}/actions/jobs/${jobId}/logs`]: { status: 302, headers: { location: `/blob/logs/${jobId}?sig=${SIGNED_SECRET}` } },
    [`/blob/logs/${jobId}`]: { text: stampedLog() },
    ...(pr === null
      ? { [`${BASE}/commits/${sha}`]: { json: { files: [{ filename: "src/cart/total.ts" }, { filename: "src/cart/format.ts" }] } } }
      : {
          [`${BASE}/pulls/${pr}`]: {
            json: { number: pr, title: "Add bulk discount to cart totals", user: { login: "example-dev" }, html_url: `https://github.com/${REPO}/pull/${pr}`, head: { sha } }
          },
          [`${BASE}/pulls/${pr}/files`]: {
            json: [{ filename: "src/cart/total.ts" }, { filename: "src/cart/format.ts" }, { filename: "tests/cart/total.test.ts" }]
          },
          [`${BASE}/commits/${sha}`]: { json: { files: [{ filename: "src/cart/total.ts" }] } }
        })
  };
}

/** The workflow-run listing entry for a spec. */
export function listingEntry(spec: RunSpec): Record<string, unknown> {
  const { runId, attempt = 1, event = "pull_request" } = spec;
  return {
    id: runId,
    run_attempt: attempt,
    name: "CI",
    event,
    status: "completed",
    conclusion: "failure",
    created_at: "2026-12-19T10:00:00Z",
    html_url: `https://github.com/${REPO}/actions/runs/${runId}`
  };
}

/** A full fake repository: a listing of the given failing runs, plus every run's routes. */
export function repositoryRoutes(specs: RunSpec[]): FakeRoutes {
  return Object.assign({ [`${BASE}/actions/runs`]: { json: { total_count: specs.length, workflow_runs: specs.map(listingEntry) } } }, ...specs.map(runRoutes));
}
