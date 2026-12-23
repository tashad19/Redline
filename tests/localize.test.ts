import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { scanImports } from "../src/localize/imports.ts";
import { localizeFailure, MAX_FILES_READ } from "../src/localize/localize.ts";
import { isCandidatePath, isTestPath, repoPathFromLogToken, safeRepoPath } from "../src/localize/paths.ts";
import { resolveSpecifier } from "../src/localize/resolve.ts";
import { findFailingTests, MAX_FAILING_TESTS } from "../src/localize/seeds.ts";
import { RepositoryReadError } from "../src/localize/types.ts";
import { confirmedFiles, findLocalizationProblems } from "../src/localize/validate.ts";
import { ETA_LOG, ETA_REPOSITORY, ETA_TEST, etaFailure, failureWithLog, memoryRepository } from "./localize-helpers.ts";

const fileIndex = (...paths: string[]) => new Set(paths);

describe("repository paths from untrusted text", () => {
  it("accepts ordinary repository paths", () => {
    for (const path of ["src/shipments/eta.ts", "tests/eta.test.ts", "src/[id]/page.tsx", "app/(group)/x.ts", ".github/workflows/ci.yml", "a b/c.ts"]) {
      assert.equal(safeRepoPath(path), path);
    }
  });

  it("refuses anything that could escape the repository or shape a request", () => {
    const hostile = [
      "../etc/passwd",
      "src/../../x.ts",
      "/etc/passwd",
      "src//x.ts",
      "./src/x.ts",
      "src/./x.ts",
      "C:/x.ts",
      "src\\x.ts",
      "src/x.ts?ref=other",
      "src/x%2e%2e.ts",
      "src/x#frag.ts",
      "src/x\u0000.ts",
      "src/x\n.ts",
      ".git/config",
      "src/ x.ts ",
      "a".repeat(400),
      "",
      "src/`x`.ts",
      "src/<x>.ts"
    ];
    for (const path of hostile) assert.equal(safeRepoPath(path), null, JSON.stringify(path.slice(0, 40)));
    assert.equal(safeRepoPath(undefined), null);
    assert.equal(safeRepoPath(42), null);
  });

  it("maps a runner-workspace path to a repository path and drops every other absolute path", () => {
    assert.equal(repoPathFromLogToken("/home/runner/work/dispatch-api/dispatch-api/tests/eta.test.ts"), "tests/eta.test.ts");
    assert.equal(repoPathFromLogToken("D:\\a\\dispatch-api\\dispatch-api\\tests\\eta.test.ts"), "tests/eta.test.ts");
    assert.equal(repoPathFromLogToken("/github/workspace/tests/eta.test.ts"), "tests/eta.test.ts");
    assert.equal(repoPathFromLogToken("./tests/eta.test.ts"), "tests/eta.test.ts");
    assert.equal(repoPathFromLogToken("/etc/tests/eta.test.ts"), null);
    assert.equal(repoPathFromLogToken("/home/runner/work/x/x/../../../etc/x.test.ts"), null);
  });

  it("tells tests from implementation files", () => {
    assert.ok(isTestPath("tests/eta.test.ts") && isTestPath("src/a.spec.js") && isTestPath("src/__tests__/a.ts") && isTestPath("tests/helpers.ts"));
    assert.equal(isTestPath("src/shipments/eta.ts"), false);
    assert.ok(isCandidatePath("src/shipments/eta.ts") && isCandidatePath("src/data/holidays.json"));
    assert.equal(isCandidatePath("tests/helpers.ts"), false);
    assert.equal(isCandidatePath("README.md"), false);
  });
});

describe("failing test files named by a job log", () => {
  it("finds the failing test of the dispatch-api run and not the passing ones", () => {
    const { tests, omitted } = findFailingTests(ETA_LOG);
    assert.deepEqual(tests.map((test) => test.path), ["tests/eta.test.ts"]);
    assert.equal(omitted, 0);
    assert.ok(tests[0]?.evidence.every((item) => ETA_LOG[item.line - 1]?.includes("tests/eta.test.ts")), "each cited line names the test");
    assert.equal(tests[0]?.read, "not_read");
  });

  it("reads Jest, node:test and mocha output, including absolute runner paths", () => {
    const log = [
      "FAIL tests/cart.test.js",
      "    at Object.<anonymous> (tests/cart.test.js:10:5)",
      "test at tests/node.test.ts:3:1",
      "    at Context.<anonymous> (/home/runner/work/app/app/test/mocha.spec.js:9:3)",
      "PASS tests/ok.test.js",
      "✔ tests/fine.test.js (3ms)"
    ];
    assert.deepEqual(findFailingTests(log).tests.map((test) => test.path), ["tests/cart.test.js", "tests/node.test.ts", "test/mocha.spec.js"]);
  });

  it("ignores source files, prose, and paths that are not safe", () => {
    const log = [
      "FAIL src/shipments/eta.ts",
      "error TS2345 in src/cart/total.ts(17,32)",
      "FAIL ../../etc/passwd.test.ts",
      "FAIL /etc/shadow.test.ts",
      "FAIL tests/a%2e%2e.test.ts",
      "FAIL tests/x?y.test.ts",
      `FAIL ${"a/".repeat(200)}x.test.ts`,
      "this test failed but names no file"
    ];
    assert.deepEqual(findFailingTests(log).tests, []);
  });

  it("keeps at most a handful of failing files and says how many were left out", () => {
    const log = Array.from({ length: MAX_FAILING_TESTS + 3 }, (_, n) => `FAIL tests/file${n}.test.ts`);
    const { tests, omitted } = findFailingTests(log);
    assert.equal(tests.length, MAX_FAILING_TESTS);
    assert.equal(omitted, 3);
  });

  it("strips terminal colour codes before matching", () => {
    assert.deepEqual(findFailingTests(["\u001b[31m FAIL \u001b[39m tests/eta.test.ts"]).tests.map((test) => test.path), ["tests/eta.test.ts"]);
  });

  it("strips trailing location punctuation from test paths", () => {
    assert.deepEqual(findFailingTests(["FAIL tests/cart.test.js:.,", "FAIL tests/other.test.ts:12:3"]).tests.map((test) => test.path), ["tests/cart.test.js", "tests/other.test.ts"]);
  });
});

describe("import scanning", () => {
  const specifiers = (source: string): string[] => scanImports(source).map((ref) => `${ref.form}:${ref.specifier}`);

  it("finds the common run-time import forms", () => {
    const source = [
      'import a from "./a.js";',
      'import { b, c as d } from "../b";',
      'import * as e from "./e";',
      'import f, { g } from "./f";',
      'import "./side-effect";',
      'export { h } from "./h";',
      'export * from "./i";',
      'export * as j from "./j";',
      'const k = require("./k");',
      'const l = await import("./l.js");',
      'import m = require("./m");'
    ].join("\n");
    assert.deepEqual(specifiers(source), [
      "import:./a.js",
      "import:../b",
      "import:./e",
      "import:./f",
      "import:./side-effect",
      "export_from:./h",
      "export_from:./i",
      "export_from:./j",
      "require:./k",
      "dynamic_import:./l.js",
      "require:./m"
    ]);
  });

  it("handles multi-line imports and reports the line of the statement", () => {
    const refs = scanImports(ETA_TEST);
    assert.deepEqual(refs.map((ref) => [ref.specifier, ref.line]), [["vitest", 1], ["../src/shipments/eta.js", 2]]);
  });

  it("leaves out type-only imports and exports, which are erased and create no run-time dependency", () => {
    const source = [
      'import type { A } from "./types";',
      'import type B from "./b";',
      'import type * as C from "./c";',
      'import { type D, type E } from "./d";',
      'export type { F } from "./f";',
      'import { type G, h } from "./mixed";',
      'import type from "./a-module-named-type";'
    ].join("\n");
    assert.deepEqual(specifiers(source), ["import:./mixed", "import:./a-module-named-type"]);
  });

  it("does not read imports inside comments, strings, templates or regular expressions", () => {
    const source = [
      '// import x from "./commented";',
      '/* import y from "./block";',
      '   require("./block2") */',
      'const s = "import z from \\"./string\\"";',
      "const t = `import w from \"./template\" ${ `nested ${ require(\"./in-template\") }` }`;",
      "const r = /import q from \"(.)\"/;",
      'const o = { import: 1 }; o.import("./property"); obj.require("./method");',
      'import real from "./real";'
    ].join("\n");
    assert.deepEqual(specifiers(source), ["import:./real"]);
  });

  it("ignores computed specifiers and a local `export { a }` that is followed by another statement", () => {
    const source = ['const name = "./x"; require(name); import(name);', "export { a };", 'import b from "./b";', "export const c = 1;"].join("\n");
    assert.deepEqual(specifiers(source), ["import:./b"]);
  });

  it("copes with hostile and malformed source without throwing", () => {
    const hostile = ['import "', "import { from", 'export * from "', "`${", "/*", "import(".repeat(1000), "\u0000".repeat(50), 'import x from "a\nb"'];
    for (const source of hostile) assert.doesNotThrow(() => scanImports(source));
    assert.deepEqual(scanImports("x".repeat(1_000_000)), []);
  });

  it("skips nested templates and quoted braces before scanning later imports", () => {
    const source = 'const t = `outer ${ { text: "}", nested: `inner ${ "}" }` } }`;\nimport real from "./real";';
    assert.deepEqual(scanImports(source), [{ specifier: "./real", form: "import", line: 2 }]);
  });
});

describe("resolving relative imports against the files at the commit", () => {
  const index = fileIndex("src/shipments/eta.ts", "src/types.ts", "src/data/holidays.json", "src/api/index.ts", "src/dual.ts", "src/dual.js", "src/both.ts", "src/both/index.ts", "tests/eta.test.ts");

  it("maps a .js specifier to its TypeScript source", () => {
    assert.deepEqual(resolveSpecifier("tests/eta.test.ts", "../src/shipments/eta.js", index), { kind: "resolved", matches: ["src/shipments/eta.ts"] });
  });

  it("resolves extensionless, JSON and directory-index imports", () => {
    assert.deepEqual(resolveSpecifier("tests/eta.test.ts", "../src/shipments/eta", index), { kind: "resolved", matches: ["src/shipments/eta.ts"] });
    assert.deepEqual(resolveSpecifier("src/shipments/eta.ts", "../data/holidays.json", index), { kind: "resolved", matches: ["src/data/holidays.json"] });
    assert.deepEqual(resolveSpecifier("tests/eta.test.ts", "../src/api", index), { kind: "resolved", matches: ["src/api/index.ts"] });
    assert.deepEqual(resolveSpecifier("tests/eta.test.ts", "../src/api////", index), { kind: "resolved", matches: ["src/api/index.ts"] });
    assert.deepEqual(resolveSpecifier("src/shipments/eta.ts", "../types.js?raw", index), { kind: "resolved", matches: ["src/types.ts"] });
  });

  it("keeps an ambiguous specifier ambiguous instead of choosing", () => {
    assert.deepEqual(resolveSpecifier("tests/a.test.ts", "../src/dual.js", index), { kind: "resolved", matches: ["src/dual.ts", "src/dual.js"] });
    assert.deepEqual(resolveSpecifier("tests/a.test.ts", "../src/both", index), { kind: "resolved", matches: ["src/both.ts", "src/both/index.ts"] });
  });

  it("reports what it cannot resolve, and does not follow packages or aliases", () => {
    assert.deepEqual(resolveSpecifier("tests/a.test.ts", "../src/missing.js", index), { kind: "unresolved", reason: "not_found" });
    assert.deepEqual(resolveSpecifier("tests/a.test.ts", "../../../outside.js", index), { kind: "unresolved", reason: "outside_repository" });
    assert.deepEqual(resolveSpecifier("tests/a.test.ts", "./a`b.js", index), { kind: "unresolved", reason: "unsafe_path" });
    for (const specifier of ["vitest", "@/shipments/eta", "~/x", "node:fs", "/abs/x", "https://x.example/y.js"]) {
      assert.deepEqual(resolveSpecifier("tests/a.test.ts", specifier, index), { kind: "not_relative" }, specifier);
    }
  });
});

describe("localizing a failing test to the changed source files", () => {
  const files = (extra: Record<string, string> = {}, drop: string[] = []): Record<string, string> => {
    const merged = { ...ETA_REPOSITORY, ...extra };
    for (const path of drop) delete merged[path];
    return merged;
  };

  it("dispatch-api: the failing test directly imports the one changed source file", async () => {
    const result = await localizeFailure(etaFailure(), memoryRepository(files()));
    assert.equal(result.status, "localized");
    assert.deepEqual(result.failingTests.map((test) => [test.path, test.read]), [["tests/eta.test.ts", "read"]]);
    assert.equal(result.candidates.length, 1);
    const [candidate] = result.candidates;
    assert.equal(candidate?.path, "src/shipments/eta.ts");
    assert.equal(candidate?.relationship, "direct_import");
    assert.equal(candidate?.confirmed, true);
    const edge = candidate?.links[0]?.chain[0];
    assert.equal(candidate?.links[0]?.testFile, "tests/eta.test.ts");
    assert.deepEqual([edge?.from, edge?.to, edge?.specifier, edge?.form, edge?.line, edge?.ambiguousWith], ["tests/eta.test.ts", "src/shipments/eta.ts", "../src/shipments/eta.js", "import", 2, []]);
    assert.match(edge?.blobSha ?? "", /^[0-9a-f]{40}$/);
    assert.deepEqual(confirmedFiles(result), ["src/shipments/eta.ts"]);
    assert.deepEqual(findLocalizationProblems(etaFailure(), result), []);
  });

  it("is deterministic: the same repository and log give the same answer", async () => {
    const first = await localizeFailure(etaFailure(), memoryRepository(files()));
    const second = await localizeFailure(etaFailure(), memoryRepository(files()));
    assert.deepEqual(second, first);
  });

  it("reads only what it needs: the failing test, and the modules on the way", async () => {
    const repository = memoryRepository(files());
    await localizeFailure(etaFailure(), repository);
    assert.deepEqual(repository.reads.sort(), ["src/shipments/eta.ts", "tests/eta.test.ts"], "the type-only import of src/types.ts is erased, so that file is never read");
    assert.equal(repository.listings, 1);
  });

  it("keeps several directly imported changed files as several confirmed candidates", async () => {
    const repo = files({
      "src/shipments/holidays.ts": "export const HOLIDAYS: string[] = [];\n",
      "tests/eta.test.ts": `${ETA_TEST}import { HOLIDAYS } from "../src/shipments/holidays.js";\nconst require2 = require("../src/types.js");\n`
    });
    const result = await localizeFailure(etaFailure(["src/shipments/eta.ts", "src/shipments/holidays.ts", "src/types.ts"]), memoryRepository(repo));
    assert.deepEqual(result.candidates.map((candidate) => [candidate.path, candidate.relationship, candidate.confirmed]), [
      ["src/shipments/eta.ts", "direct_import", true],
      ["src/shipments/holidays.ts", "direct_import", true],
      ["src/types.ts", "direct_import", true]
    ]);
    assert.deepEqual(confirmedFiles(result), ["src/shipments/eta.ts", "src/shipments/holidays.ts", "src/types.ts"]);
  });

  it("treats an import through another module as an unconfirmed, indirect candidate with its whole chain", async () => {
    const repo = files({ "tests/eta.test.ts": 'import { handler } from "../src/server.js";\nexport const x = handler;\n' });
    const result = await localizeFailure(etaFailure(), memoryRepository(repo));
    assert.equal(result.status, "localized");
    const [candidate] = result.candidates;
    assert.deepEqual([candidate?.path, candidate?.relationship, candidate?.confirmed], ["src/shipments/eta.ts", "indirect_import", false]);
    assert.deepEqual(candidate?.links[0]?.chain.map((edge) => [edge.from, edge.to, edge.line]), [["tests/eta.test.ts", "src/server.ts", 1], ["src/server.ts", "src/shipments/eta.ts", 1]]);
    assert.deepEqual(confirmedFiles(result), []);
    assert.deepEqual(findLocalizationProblems(etaFailure(), result), []);
  });

  it("follows a re-export through a barrel file", async () => {
    const repo = files({
      "src/index.ts": 'export * from "./shipments/eta.js";\n',
      "tests/eta.test.ts": 'import { estimateDelivery } from "../src/index.js";\nexport const x = estimateDelivery;\n'
    });
    const [candidate] = (await localizeFailure(etaFailure(), memoryRepository(repo))).candidates;
    assert.equal(candidate?.relationship, "indirect_import");
    assert.deepEqual(candidate?.links[0]?.chain.map((edge) => edge.form), ["import", "export_from"]);
  });

  it("follows a bounded chain and does not loop on a cycle", async () => {
    const repo = files({
      "src/a.ts": 'import "./b.js"; import "./shipments/eta.js";\n',
      "src/b.ts": 'import "./a.js";\n',
      "tests/eta.test.ts": 'import "../src/a.js";\n'
    });
    const result = await localizeFailure(etaFailure(), memoryRepository(repo));
    assert.equal(result.candidates[0]?.links[0]?.chain.length, 2);

    const deep = files({ "tests/eta.test.ts": 'import "../src/c1.js";\n' });
    for (let n = 1; n <= 8; n += 1) deep[`src/c${n}.ts`] = n === 8 ? 'import "./shipments/eta.js";\n' : `import "./c${n + 1}.js";\n`;
    assert.equal((await localizeFailure(etaFailure(), memoryRepository(deep))).status, "no_candidates", "a chain longer than the limit is not followed");
  });

  it("reports an unresolved import and finds no candidate through it", async () => {
    const repo = files({ "tests/eta.test.ts": 'import { x } from "../src/shipments/missing.js";\nimport { y } from "../../../outside.js";\nimport "vitest";\n' });
    const result = await localizeFailure(etaFailure(), memoryRepository(repo));
    assert.equal(result.status, "no_candidates");
    assert.equal(result.reason, "no_related_changed_file");
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.unresolvedImports.map((item) => [item.specifier, item.reason, item.line]), [["../src/shipments/missing.js", "not_found", 1], ["../../../outside.js", "outside_repository", 2]]);
    assert.equal(result.limits.nonRelativeImportsSkipped, 1);
  });

  it("does not relate a changed file that no failing test imports", async () => {
    const repo = files({ "src/other/util.ts": "export const u = 1;\n", "tests/eta.test.ts": 'import "../src/types.js";\n' });
    const result = await localizeFailure(etaFailure(["src/other/util.ts", "README.md", "src/shipments/eta.ts"]), memoryRepository(repo));
    assert.equal(result.status, "no_candidates");
    assert.deepEqual(result.otherChangedFiles, [
      { path: "README.md", role: "not_code" },
      { path: "src/other/util.ts", role: "unrelated" },
      { path: "src/shipments/eta.ts", role: "unrelated" }
    ]);
  });

  it("orders unrelated files alphabetically", async () => {
    const changed = ["src/Z.ts", "src/a.ts"];
    const result = await localizeFailure(etaFailure(changed), memoryRepository(files({ "tests/eta.test.ts": 'import "../src/types.js";\n' })));
    assert.deepEqual(result.otherChangedFiles.map((item) => item.path), [...changed].sort((a, b) => a.localeCompare(b)));
  });

  it("does not relate a source file that only a passing test imports", async () => {
    const repo = files({ "src/billing.ts": "export const b = 1;\n", "tests/billing.test.ts": 'import "../src/billing.js";\n', "tests/eta.test.ts": 'import "../src/types.js";\n' });
    const result = await localizeFailure(etaFailure(["src/billing.ts"]), memoryRepository(repo));
    assert.equal(result.status, "no_candidates");
    assert.deepEqual(result.otherChangedFiles, [{ path: "src/billing.ts", role: "unrelated" }]);
  });

  it("never treats a changed test file as the implementation", async () => {
    const result = await localizeFailure(etaFailure(["tests/eta.test.ts"]), memoryRepository(files()));
    assert.equal(result.status, "no_candidates");
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.otherChangedFiles, [{ path: "tests/eta.test.ts", role: "test_file" }]);

    const helper = files({ "tests/helpers.ts": "export const h = 1;\n", "tests/eta.test.ts": 'import "./helpers.js";\n' });
    const viaHelper = await localizeFailure(etaFailure(["tests/helpers.ts"]), memoryRepository(helper));
    assert.deepEqual(viaHelper.candidates, [], "a changed test helper is not an implementation candidate");
    assert.deepEqual(viaHelper.otherChangedFiles, [{ path: "tests/helpers.ts", role: "test_file" }]);
  });

  it("keeps an ambiguous import ambiguous: the candidate is shown but never confirmed", async () => {
    const repo = files({
      "src/shipments/eta.js": "// committed build output\n",
      "tests/eta.test.ts": 'import { estimateDelivery } from "../src/shipments/eta.js";\nexport const x = estimateDelivery;\n'
    });
    const result = await localizeFailure(etaFailure(), memoryRepository(repo));
    const [candidate] = result.candidates;
    assert.deepEqual([candidate?.path, candidate?.relationship, candidate?.confirmed], ["src/shipments/eta.ts", "ambiguous_import", false]);
    assert.deepEqual(candidate?.links[0]?.chain[0]?.ambiguousWith, ["src/shipments/eta.js"]);
    assert.deepEqual(confirmedFiles(result), []);
    assert.deepEqual(findLocalizationProblems(etaFailure(), result), []);
  });

  it("uses the strongest relationship when several failing tests reach the same file", async () => {
    const log = [...ETA_LOG, " FAIL  tests/server.test.ts > handler"];
    const failure = failureWithLog(log, ["src/shipments/eta.ts"]);
    const result = await localizeFailure(failure, memoryRepository(files()));
    const [candidate] = result.candidates;
    assert.equal(candidate?.relationship, "direct_import");
    assert.deepEqual(candidate?.links.map((link) => [link.testFile, link.chain.length]), [["tests/eta.test.ts", 1], ["tests/server.test.ts", 2]]);
  });

  it("ignores hostile text in a repository's own files", async () => {
    const repo = files({ "tests/eta.test.ts": 'import "../src/shipments/eta.js";\nimport "../src/a`b.js";\nimport "../../../../etc/passwd";\nrequire("./x\\u0000y");\n' });
    const result = await localizeFailure(etaFailure(), memoryRepository(repo));
    assert.deepEqual(result.candidates.map((candidate) => candidate.path), ["src/shipments/eta.ts"]);
    assert.ok(result.unresolvedImports.every((item) => !/[`\u0000]/.test(item.specifier) || item.reason === "unsafe_path"));
  });

  it("is not applicable when the log names no failing test, and does not touch the repository", async () => {
    const repository = memoryRepository(files());
    const result = await localizeFailure(failureWithLog(["src/cart/total.ts(17,32): error TS2345: bad"], ["src/cart/total.ts"]), repository);
    assert.deepEqual([result.status, result.reason], ["not_applicable", "no_failing_test_in_log"]);
    assert.equal(repository.listings, 0);
    assert.deepEqual(repository.reads, []);
  });

  it("is unavailable, not 'nothing related', when the changed files are not known", async () => {
    const repository = memoryRepository(files());
    const result = await localizeFailure(etaFailure([]), repository);
    assert.deepEqual([result.status, result.reason], ["unavailable", "no_changed_files"]);
    const unknown = await localizeFailure({ ...etaFailure(), changedFilesSource: "unavailable" }, repository);
    assert.equal(unknown.status, "unavailable");
  });

  it("is unavailable, not 'nothing related', when the repository cannot be read", async () => {
    for (const code of ["GITHUB_RATE_LIMITED", "GITHUB_FORBIDDEN", "GITHUB_SERVER_ERROR", "GITHUB_TIMEOUT"]) {
      const result = await localizeFailure(etaFailure(), memoryRepository(files(), { fail: new RepositoryReadError("service", code, "service said no") }));
      assert.deepEqual([result.status, result.reason], ["unavailable", "repository_unavailable"]);
      assert.match(result.detail ?? "", new RegExp(code));
      assert.deepEqual(result.candidates, []);
    }
  });

  it("is unavailable when the file list is truncated, because a missing file cannot then be told from an unlisted one", async () => {
    const result = await localizeFailure(etaFailure(), memoryRepository(files(), { truncated: true }));
    assert.deepEqual([result.status, result.reason], ["unavailable", "repository_unavailable"]);
    assert.match(result.detail ?? "", /too large/);
  });

  it("is unavailable when the failing test is not in the repository at that commit, or cannot be read", async () => {
    const missing = await localizeFailure(etaFailure(), memoryRepository(files({}, ["tests/eta.test.ts"])));
    assert.deepEqual([missing.status, missing.reason, missing.failingTests[0]?.read], ["unavailable", "failing_test_unreadable", "missing"]);
    const large = await localizeFailure(etaFailure(), memoryRepository(files(), { tooLarge: ["tests/eta.test.ts"] }));
    assert.deepEqual([large.status, large.failingTests[0]?.read, large.limits.unreadableFiles], ["unavailable", "unreadable", 1]);
  });

  it("flags an exhausted read budget so missing indirect links are not mistaken for absence", async () => {
    const repo = files({ "tests/eta.test.ts": 'import "../src/n0.js";\n' });
    // Each module imports six others, so more files are reachable within the chain limit than the budget allows to be read.
    for (let n = 0; n < 300; n += 1) repo[`src/n${n}.ts`] = Array.from({ length: 6 }, (_, k) => `import "./n${n * 6 + k + 1}.js";`).join("\n");
    const result = await localizeFailure(etaFailure(["src/shipments/eta.ts"]), memoryRepository(repo));
    assert.equal(result.limits.budgetExhausted, true);
    assert.equal(result.limits.filesRead, MAX_FILES_READ);
  });
});

describe("a localization that does not hold together is caught", () => {
  const good = async () => localizeFailure(etaFailure(), memoryRepository(ETA_REPOSITORY));
  const mutated = async (change: (value: Awaited<ReturnType<typeof good>>) => void) => {
    const value = structuredClone(await good());
    change(value);
    return findLocalizationProblems(etaFailure(), value);
  };

  it("rejects a candidate the change did not touch", async () => {
    assert.match((await mutated((v) => void (v.candidates[0]!.path = "src/types.ts"))).join(), /not a file changed/);
  });

  it("rejects a broken chain, a path escape, or a chain that starts anywhere but at a failing test", async () => {
    assert.match((await mutated((v) => void (v.candidates[0]!.links[0]!.chain = []))).join(), /empty/);
    assert.match((await mutated((v) => void (v.candidates[0]!.links[0]!.chain[0]!.to = "src/other.ts"))).join(), /does not end at/);
    assert.match((await mutated((v) => void (v.candidates[0]!.links[0]!.chain[0]!.from = "src/server.ts"))).join(), /does not start at/);
    assert.match((await mutated((v) => void (v.candidates[0]!.links[0]!.testFile = "tests/other.test.ts"))).join(), /not a failing test that was read/);
    assert.match((await mutated((v) => void (v.candidates[0]!.links[0]!.chain[0]!.from = "../x.ts"))).join(), /unsafe path/);
  });

  it("rejects a relationship or confirmed flag that the imports do not support", async () => {
    assert.match((await mutated((v) => void (v.candidates[0]!.relationship = "indirect_import"))).join(), /imports show direct_import/);
    assert.match((await mutated((v) => void (v.candidates[0]!.confirmed = false))).join(), /confirmed flag/);
    const indirect = structuredClone(await localizeFailure(etaFailure(), memoryRepository({ ...ETA_REPOSITORY, "tests/eta.test.ts": 'import "../src/server.js";\n' })));
    indirect.candidates[0]!.confirmed = true;
    indirect.candidates[0]!.relationship = "direct_import";
    assert.ok(findLocalizationProblems(etaFailure(), indirect).length > 0, "an indirect chain cannot be relabelled as direct");
  });

  it("rejects a failing test the log does not name, an unsafe test path and a commit mismatch", async () => {
    assert.match((await mutated((v) => void (v.failingTests[0]!.evidence[0]!.line = 1))).join(), /does not name failing test/);
    assert.match((await mutated((v) => void (v.failingTests[0]!.path = "../../etc/x.test.ts"))).join(), /not a safe repository path/);
    assert.match((await mutated((v) => void (v.commitSha = "0".repeat(40)))).join(), /different commit/);
    assert.match((await mutated((v) => void (v.status = "no_candidates"))).join(), /status disagrees/);
  });
});
