import { createHash } from "node:crypto";
import { RepositoryReadError, type RepositoryReader } from "../src/localize/types.ts";
import type { FailedCiRun } from "../src/engine/types.ts";
import { BASE, shaFor, type FakeRoutes } from "./fake-github.ts";
import { sampleFailure } from "./investigator-helpers.ts";

export const ETA_SHA = "fa3cefc1b185836f99be9752b9aad0866ff876b1";

/** The shape of the real dispatch-api failure (run 50672014480): vitest names only the failing test, never the source it imports. */
export const ETA_LOG: string[] = [
  "> dispatch-api@1.0.0 test",
  "> vitest run",
  "",
  " RUN  v2.1.8 /home/runner/work/dispatch-api/dispatch-api",
  "",
  " ✓ tests/trackingNumber.test.ts (7 tests) 12ms",
  " ✓ tests/server.test.ts (2 tests) 30ms",
  " ❯ tests/eta.test.ts (12 tests | 2 failed) 8ms",
  "   ✓ business day helpers > treats weekends and listed holidays as non-business days 1ms",
  "   × estimateDelivery > starts counting on Monday when handed over on a Saturday 1ms",
  "   ✓ estimateDelivery > skips Christmas Day 0ms",
  "   × estimateDelivery > starts after a holiday when handed over on one 1ms",
  " ✓ tests/types.test.ts (1 test) 3ms",
  "",
  "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯",
  "",
  " FAIL  tests/eta.test.ts > estimateDelivery > starts counting on Monday when handed over on a Saturday",
  "AssertionError: expected '2026-12-23' to be '2026-12-24' // Object.is equality",
  "",
  'Expected: "2026-12-24"',
  'Received: "2026-12-23"',
  "",
  " ❯ tests/eta.test.ts:48:46",
  "     47|   it(\"starts counting on Monday when handed over on a Saturday\", () => {",
  '     48|     expect(eta("2026-12-19", "standard", 1)).toBe("2026-12-24");',
  "",
  " FAIL  tests/eta.test.ts > estimateDelivery > starts after a holiday when handed over on one",
  "AssertionError: expected '2026-12-30' to be '2026-12-31' // Object.is equality",
  "",
  " ❯ tests/eta.test.ts:57:46",
  "",
  " Test Files  1 failed | 6 passed (7)",
  "      Tests  2 failed | 38 passed (40)"
];

export const ETA_TEST = `import { describe, expect, it } from "vitest";
import {
  addBusinessDays,
  estimateDelivery,
  toIsoDate,
} from "../src/shipments/eta.js";
import type { ServiceLevel, Zone } from "../src/types.js";

describe("estimateDelivery", () => {
  it("rolls over a weekend", () => {
    expect(toIsoDate(estimateDelivery(new Date(), "standard" as ServiceLevel, 1 as Zone))).toBe("x");
  });
});
`;

/** The files of a small repository shaped like dispatch-api, at the failing commit. */
export const ETA_REPOSITORY: Record<string, string> = {
  "package.json": '{ "name": "dispatch-api" }',
  "README.md": "# dispatch-api",
  "src/types.ts": "export type Zone = 1 | 2 | 3 | 4 | 5;\nexport type ServiceLevel = 'economy' | 'standard' | 'express';\n",
  "src/shipments/eta.ts": 'import type { ServiceLevel, Zone } from "../types.js";\nexport function estimateDelivery(d: Date, l: ServiceLevel, z: Zone): Date { return d; }\n',
  "src/server.ts": 'import { estimateDelivery } from "./shipments/eta.js";\nexport const handler = estimateDelivery;\n',
  "tests/eta.test.ts": ETA_TEST,
  "tests/server.test.ts": 'import { handler } from "../src/server.js";\nexport const x = handler;\n',
  "tests/trackingNumber.test.ts": "export {};\n",
  "tests/types.test.ts": "export {};\n"
};

const blobSha = (text: string): string => createHash("sha1").update(text).digest("hex");

export type MemoryRepository = RepositoryReader & { reads: string[]; listings: number };

/** An in-memory repository. `truncated` cuts the file list short; `fail` makes every read fail like an unreachable service; `tooLarge` marks files too big to scan. */
export function memoryRepository(files: Record<string, string>, options: { truncated?: boolean; fail?: RepositoryReadError; tooLarge?: string[] } = {}): MemoryRepository {
  const repository: MemoryRepository = {
    reads: [],
    listings: 0,
    async listFiles() {
      repository.listings += 1;
      if (options.fail) throw options.fail;
      return { paths: Object.keys(files), complete: options.truncated !== true };
    },
    async readFile(path) {
      repository.reads.push(path);
      if (options.fail) throw options.fail;
      if (options.tooLarge?.includes(path)) throw new RepositoryReadError("file", "FILE_TOO_LARGE", "too large");
      const text = files[path];
      return text === undefined ? null : { text, blobSha: blobSha(text) };
    }
  };
  return repository;
}

export function failureWithLog(log: string[], changedFiles: string[], overrides: Partial<FailedCiRun> = {}): FailedCiRun {
  return {
    ...sampleFailure,
    source: { kind: "github-api", apiUrl: "https://api.github.com", fetchedAt: "2026-12-20T19:52:10.003Z" },
    repository: "tashad19/dispatch-api",
    commit: { sha: ETA_SHA, branch: "fix/weekend-pickup-eta" },
    pullRequest: { number: 2, title: "fix(eta)", headSha: ETA_SHA, author: "tashad19", url: "https://github.com/tashad19/dispatch-api/pull/2" },
    failedJob: { ...sampleFailure.failedJob, log },
    changedFiles,
    changedFilesSource: "pull_request",
    ...overrides
  };
}

export const etaFailure = (changedFiles: string[] = ["src/shipments/eta.ts"]): FailedCiRun => failureWithLog(ETA_LOG, changedFiles);

/** The fake GitHub routes that serve a repository's file list and file bodies at a commit (the `git/trees` and `contents` endpoints). */
export function repositoryContentRoutes(files: Record<string, string>, sha: string, repoBase = BASE): FakeRoutes {
  const routes: FakeRoutes = {
    [`${repoBase}/git/trees/${sha}`]: { json: { sha, truncated: false, tree: Object.keys(files).map((path) => ({ path, type: "blob", sha: blobSha(files[path] as string) })) } }
  };
  for (const [path, text] of Object.entries(files)) {
    routes[`${repoBase}/contents/${path.split("/").map(encodeURIComponent).join("/")}`] = {
      json: { type: "file", encoding: "base64", size: text.length, sha: blobSha(text), path, content: Buffer.from(text).toString("base64").replace(/(.{60})/g, "$1\n") }
    };
  }
  return routes;
}

export { shaFor };
