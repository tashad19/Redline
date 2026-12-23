import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { GitHubApiError, GitHubClient, parseNextLink, type GitHubClientOptions, type GitHubRequestEvent } from "../src/github/client.ts";
import { BASE, SIGNED_SECRET, TEST_TOKEN, startFakeGitHub, type FakeGitHub, type FakeRoutes } from "./fake-github.ts";

const servers: FakeGitHub[] = [];
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

async function fakeWith(routes: FakeRoutes): Promise<FakeGitHub> {
  const server = await startFakeGitHub(routes);
  servers.push(server);
  return server;
}

const FAST = { retryBaseDelayMs: 1, retryMaxDelayMs: 2 } as const;
const clientFor = (fake: FakeGitHub, extra: Partial<GitHubClientOptions> = {}): GitHubClient =>
  new GitHubClient({ token: TEST_TOKEN, apiUrl: fake.url, ...FAST, ...extra });

async function failure(promise: Promise<unknown>): Promise<GitHubApiError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof GitHubApiError, `expected a GitHubApiError, got ${String(error)}`);
    return error;
  }
  return assert.fail("expected the call to fail");
}

describe("GitHub client: requests", () => {
  it("sends authenticated, versioned GET requests with the query it was given", async () => {
    const fake = await fakeWith({ [`${BASE}/ping`]: { json: { ok: true } } });
    assert.deepEqual(await clientFor(fake).getJson(`${BASE}/ping`, { status: "failure", page: 2 }), { ok: true });
    const [request] = fake.requests;
    assert.equal(request?.method, "GET");
    assert.equal(request?.headers.authorization, `Bearer ${TEST_TOKEN}`);
    assert.equal(request?.headers["x-github-api-version"], "2022-11-28");
    assert.match(String(request?.headers.accept), /application\/vnd\.github\+json/);
    assert.equal(request?.headers["user-agent"], "redline-ci-watcher");
    assert.equal(request?.query.get("status"), "failure");
    assert.equal(request?.query.get("page"), "2");
  });

  it("can only read: it has no write methods, and everything it sends is a GET", async () => {
    const methods = Object.getOwnPropertyNames(GitHubClient.prototype).filter((name) => name !== "constructor");
    assert.deepEqual(methods.sort(), ["getJson", "getLogTail", "paginate", "redact", "scoped"]);
    const fake = await fakeWith({ [`${BASE}/ping`]: { json: {} } });
    await clientFor(fake).getJson(`${BASE}/ping`);
    assert.ok(fake.requests.every((request) => request.method === "GET"));
  });

  it("rejects an unusable token and an unsafe API URL before any request", () => {
    for (const token of ["", "has space", "line\nbreak"]) assert.throws(() => new GitHubClient({ token }), /token/);
    for (const apiUrl of ["http://api.example.com", "ftp://api.github.com", "not a url", "https://user:pw@api.github.com", "https://api.github.com/?x=1"]) {
      assert.throws(() => new GitHubClient({ token: TEST_TOKEN, apiUrl }), (error: unknown) => error instanceof GitHubApiError && error.code === "GITHUB_NOT_CONFIGURED", apiUrl);
    }
    new GitHubClient({ token: TEST_TOKEN, apiUrl: "http://127.0.0.1:9999" }); // loopback http is the one allowed exception
    assert.equal(new GitHubClient({ token: TEST_TOKEN, apiUrl: "https://ghe.example.com/api/v3///" }).apiUrl, "https://ghe.example.com/api/v3");
  });

  it("reports a body that is not JSON as a bad response", async () => {
    const fake = await fakeWith({ [`${BASE}/ping`]: { text: "<html>oops</html>" } });
    assert.equal((await failure(clientFor(fake).getJson(`${BASE}/ping`))).code, "GITHUB_BAD_RESPONSE");
  });
});

describe("GitHub client: pagination", () => {
  const pageRoute = (fake: () => string, linkFor: (page: number) => string | null) => (request: { query: URLSearchParams }) => {
    const page = Number(request.query.get("page") ?? "1");
    const link = linkFor(page);
    return { json: page === 1 ? [1, 2] : [3], ...(link === null ? {} : { headers: { link: `<${link}>; rel="next"` } }) };
  };

  it("follows Link headers across pages, asking for 100 per page", async () => {
    let origin = "";
    const fake = await fakeWith({ [`${BASE}/items`]: pageRoute(() => origin, (page) => (page === 1 ? `${origin}${BASE}/items?per_page=100&page=2` : null)) });
    origin = fake.url;
    const result = await clientFor(fake).paginate(`${BASE}/items`, {}, (body) => body as unknown[], 5);
    assert.deepEqual(result, { items: [1, 2, 3], truncated: false });
    assert.equal(fake.requests[0]?.query.get("per_page"), "100");
    assert.equal(fake.requests.length, 2);
  });

  it("stops at the page limit and says more pages existed", async () => {
    let origin = "";
    const fake = await fakeWith({ [`${BASE}/items`]: pageRoute(() => origin, () => `${origin}${BASE}/items?page=2`) });
    origin = fake.url;
    const result = await clientFor(fake).paginate(`${BASE}/items`, {}, (body) => body as unknown[], 1);
    assert.deepEqual(result, { items: [1, 2], truncated: true });
    assert.equal(fake.requests.length, 1);
  });

  it("refuses a next link that points to another origin, so the token cannot be steered away", async () => {
    const fake = await fakeWith({ [`${BASE}/items`]: { json: [1], headers: { link: '<https://evil.example/items?page=2>; rel="next"' } } });
    assert.equal((await failure(clientFor(fake).paginate(`${BASE}/items`, {}, (body) => body as unknown[], 5))).code, "GITHUB_BAD_RESPONSE");
  });

  it("parses a Link header with several relations", () => {
    assert.equal(parseNextLink('<https://a/x?page=1>; rel="prev", <https://a/x?page=3>; rel="next", <https://a/x?page=9>; rel="last"'), "https://a/x?page=3");
    assert.equal(parseNextLink('<https://a/x?page=1>; rel="prev"'), null);
    assert.equal(parseNextLink(null), null);
    assert.equal(parseNextLink('prefix <https://a/next> \t; \trel=next'), "https://a/next");
    assert.equal(parseNextLink('<>; rel=next, <https://a/next>; rel="NEXT"'), "https://a/next");
    assert.equal(parseNextLink(`<${"<".repeat(20_000)}`), null);
  });
});

describe("GitHub client: errors, retries and rate limits", () => {
  it("retries a transient 503 and then succeeds", async () => {
    const fake = await fakeWith({ [`${BASE}/ping`]: [{ status: 503, json: { message: "busy" } }, { json: { ok: 1 } }] });
    assert.deepEqual(await clientFor(fake).getJson(`${BASE}/ping`), { ok: 1 });
    assert.equal(fake.hits(`${BASE}/ping`), 2);
  });

  it("gives up after a bounded number of retries and calls the failure retryable", async () => {
    const fake = await fakeWith({ [`${BASE}/ping`]: { status: 502, json: { message: "bad gateway" } } });
    const error = await failure(clientFor(fake, { maxRetries: 2 }).getJson(`${BASE}/ping`));
    assert.equal(error.code, "GITHUB_SERVER_ERROR");
    assert.equal(error.retryable, true);
    assert.equal(fake.hits(`${BASE}/ping`), 3, "one attempt plus two retries, no more");
  });

  it("does not retry errors that asking again cannot fix, and names the cause", async () => {
    const cases: [number, string, RegExp][] = [
      [401, "GITHUB_UNAUTHORIZED", /token/],
      [403, "GITHUB_FORBIDDEN", /permission/],
      [404, "GITHUB_NOT_FOUND", /404/],
      [410, "GITHUB_GONE", /gone/],
      [422, "GITHUB_REQUEST_REJECTED", /422/]
    ];
    for (const [status, code, message] of cases) {
      const fake = await fakeWith({ [`${BASE}/ping`]: { status, json: { message: "Resource not accessible by personal access token" } } });
      const error = await failure(clientFor(fake).getJson(`${BASE}/ping`));
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(error.retryable, false);
      assert.match(error.message, message);
      assert.equal(fake.hits(`${BASE}/ping`), 1, `${status} must not be retried`);
    }
  });

  it("waits out a short rate limit using Retry-After, then succeeds", async () => {
    const fake = await fakeWith({ [`${BASE}/ping`]: [{ status: 429, headers: { "retry-after": "2" } }, { json: { ok: 1 } }] });
    const sleeps: number[] = [];
    const client = clientFor(fake, { sleep: async (ms) => void sleeps.push(ms) });
    assert.deepEqual(await client.getJson(`${BASE}/ping`), { ok: 1 });
    assert.deepEqual(sleeps, [2_000]);
  });

  it("treats a secondary rate limit (403 with a message and Retry-After) as a wait, not as missing permission", async () => {
    const fake = await fakeWith({
      [`${BASE}/ping`]: [{ status: 403, headers: { "retry-after": "1" }, json: { message: "You have exceeded a secondary rate limit." } }, { json: { ok: 1 } }]
    });
    const sleeps: number[] = [];
    assert.deepEqual(await clientFor(fake, { sleep: async (ms) => void sleeps.push(ms) }).getJson(`${BASE}/ping`), { ok: 1 });
    assert.deepEqual(sleeps, [1_000]);
  });

  it("waits until the reset time when the primary limit resets soon", async () => {
    const now = 1_800_000_000_000;
    const fake = await fakeWith({
      [`${BASE}/ping`]: [{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 5) }, json: { message: "API rate limit exceeded" } }, { json: { ok: 1 } }]
    });
    const sleeps: number[] = [];
    assert.deepEqual(await clientFor(fake, { now: () => now, sleep: async (ms) => void sleeps.push(ms) }).getJson(`${BASE}/ping`), { ok: 1 });
    assert.deepEqual(sleeps, [6_000], "the five seconds until reset plus a one second margin");
  });

  it("reports a rate limit that resets far in the future instead of sleeping on it", async () => {
    const resetAt = Math.floor(Date.now() / 1000) + 3_600;
    const fake = await fakeWith({
      [`${BASE}/ping`]: { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetAt) }, json: { message: "API rate limit exceeded" } }
    });
    const sleeps: number[] = [];
    const error = await failure(clientFor(fake, { sleep: async (ms) => void sleeps.push(ms) }).getJson(`${BASE}/ping`));
    assert.equal(error.code, "GITHUB_RATE_LIMITED");
    assert.equal(error.retryable, true);
    assert.equal(error.resetAt?.getTime(), resetAt * 1000);
    assert.deepEqual(sleeps, []);
    assert.equal(fake.hits(`${BASE}/ping`), 1);
  });

  it("retries a network failure a bounded number of times", async () => {
    let calls = 0;
    const fetchFails = async (): Promise<Response> => {
      calls += 1;
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    };
    const error = await failure(new GitHubClient({ token: TEST_TOKEN, fetch: fetchFails as typeof fetch, maxRetries: 2, ...FAST }).getJson(`${BASE}/ping`));
    assert.equal(error.code, "GITHUB_NETWORK_ERROR");
    assert.equal(error.retryable, true);
    assert.match(error.message, /ECONNREFUSED/);
    assert.equal(calls, 3);
  });

  it("times out a server that never answers, retries once, then fails", async () => {
    const fake = await fakeWith({ [`${BASE}/ping`]: { hang: true } });
    const started = Date.now();
    const error = await failure(clientFor(fake, { requestTimeoutMs: 100, maxRetries: 1 }).getJson(`${BASE}/ping`));
    assert.equal(error.code, "GITHUB_TIMEOUT");
    assert.equal(error.retryable, true);
    assert.equal(fake.hits(`${BASE}/ping`), 2);
    assert.ok(Date.now() - started < 5_000);
  });

  it("stops at once when the caller's deadline has passed, and also during a wait between retries", async () => {
    const fake = await fakeWith({ [`${BASE}/ping`]: { status: 503, json: {} } });
    const aborted = AbortSignal.abort();
    const early = await failure(clientFor(fake, { signal: aborted }).getJson(`${BASE}/ping`));
    assert.equal(early.code, "GITHUB_TIMEOUT");
    assert.equal(early.retryable, false);
    assert.equal(fake.requests.length, 0);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    const waiting = await failure(clientFor(fake, { signal: controller.signal, retryBaseDelayMs: 30_000, retryMaxDelayMs: 30_000 }).getJson(`${BASE}/ping`));
    assert.equal(waiting.code, "GITHUB_TIMEOUT");
    assert.equal(waiting.retryable, false);
    assert.ok(Date.now() - started < 5_000, "the retry wait was cut short");
  });
});

describe("GitHub client: secrets", () => {
  it("never puts the token or a signed URL into an error message or an audit event", async () => {
    const events: GitHubRequestEvent[] = [];
    const fake = await fakeWith({
      [`${BASE}/ping`]: { status: 422, json: { message: `validation failed for ${TEST_TOKEN}` } },
      [`${BASE}/logs`]: { status: 302, headers: { location: `/blob/x?sig=${SIGNED_SECRET}` } },
      "/blob/x": { text: "a\nb\n" }
    });
    const client = clientFor(fake, { observer: (event) => events.push(event) });
    const error = await failure(client.getJson(`${BASE}/ping`));
    assert.ok(!error.message.includes(TEST_TOKEN));
    assert.match(error.message, /\*\*\*/);
    await client.getLogTail(`${BASE}/logs`, { maxBytes: 1_000, keepLines: 10 });
    const audit = JSON.stringify(events);
    assert.ok(!audit.includes(TEST_TOKEN) && !audit.includes(SIGNED_SECRET) && !audit.includes("sig="));
    assert.equal(client.redact(`x ${TEST_TOKEN} y`), "x *** y");
  });
});

describe("GitHub client: log download", () => {
  const log = (lines: number): string => `\uFEFF${Array.from({ length: lines }, (_, index) => `line ${index + 1}`).join("\r\n")}`;

  it("keeps only the last lines of a long log and counts what it dropped, handling CRLF and a BOM", async () => {
    const fake = await fakeWith({ [`${BASE}/logs`]: { text: log(3_000) } });
    const tail = await clientFor(fake).getLogTail(`${BASE}/logs`, { maxBytes: 1_000_000, keepLines: 100 });
    assert.equal(tail.lines.length, 100);
    assert.equal(tail.omittedLines, 2_900);
    assert.equal(tail.lines[0], "line 2901");
    assert.equal(tail.lines.at(-1), "line 3000");
    assert.ok(tail.lines.every((line) => !line.includes("\r")));
  });

  it("returns a short log whole, removing the BOM", async () => {
    const fake = await fakeWith({ [`${BASE}/logs`]: { text: log(3) } });
    assert.deepEqual(await clientFor(fake).getLogTail(`${BASE}/logs`, { maxBytes: 1_000, keepLines: 100 }), { lines: ["line 1", "line 2", "line 3"], omittedLines: 0 });
  });

  it("refuses a log over the byte limit rather than cutting off its end", async () => {
    const fake = await fakeWith({ [`${BASE}/logs`]: { text: log(5_000) } });
    const error = await failure(clientFor(fake).getLogTail(`${BASE}/logs`, { maxBytes: 1_000, keepLines: 100 }));
    assert.equal(error.code, "GITHUB_LOG_TOO_LARGE");
    assert.equal(error.retryable, false);
  });

  it("follows the redirect to log storage without sending the token there", async () => {
    const calls: { url: string; authorization: string | undefined }[] = [];
    const fakeFetch = (async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, authorization: (init?.headers as Record<string, string>).authorization });
      return url.startsWith("https://api.github.com/")
        ? new Response(null, { status: 302, headers: { location: `https://blob.example.net/logs/1?sig=${SIGNED_SECRET}` } })
        : new Response("one\ntwo\n");
    }) as typeof fetch;
    const events: GitHubRequestEvent[] = [];
    const client = new GitHubClient({ token: TEST_TOKEN, fetch: fakeFetch, observer: (event) => events.push(event) });
    assert.deepEqual((await client.getLogTail(`${BASE}/jobs/1/logs`, { maxBytes: 1_000, keepLines: 10 })).lines, ["one", "two"]);
    assert.equal(calls[0]?.authorization, `Bearer ${TEST_TOKEN}`);
    assert.equal(calls[1]?.authorization, undefined, "the storage host must never see the token");
    assert.deepEqual(events.map((event) => event.target), [`${BASE}/jobs/1/logs`, "https://blob.example.net"]);
    assert.ok(!JSON.stringify(events).includes(SIGNED_SECRET));
  });

  it("refuses a redirect to plain http on another host, and a redirect loop", async () => {
    const hop = (location: string) => (async () => new Response(null, { status: 302, headers: { location } })) as unknown as typeof fetch;
    const insecure = await failure(new GitHubClient({ token: TEST_TOKEN, fetch: hop("http://evil.example/logs") }).getLogTail(`${BASE}/logs`, { maxBytes: 10, keepLines: 1 }));
    assert.equal(insecure.code, "GITHUB_BAD_RESPONSE");
    const loop = await failure(new GitHubClient({ token: TEST_TOKEN, fetch: hop("https://api.github.com/again") }).getLogTail(`${BASE}/logs`, { maxBytes: 10, keepLines: 1 }));
    assert.equal(loop.code, "GITHUB_BAD_RESPONSE");
  });
});
