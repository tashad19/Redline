import { cleanLogLine } from "../engine/investigator/log-view.ts";
import { isCodePath, isTestPath, repoPathFromLogToken } from "./paths.ts";
import type { FailingTest } from "./types.ts";

export const MAX_FAILING_TESTS = 5;
const MAX_EVIDENCE_PER_TEST = 3;

// A test that failed, as the common runners print it: vitest and jest `FAIL path`, vitest `❯ path (n tests | m failed)`,
// `×`/`✗`/`✖` marks, TAP `not ok`. A passing file line carries `✓`/`PASS` instead.
const FAILURE_WORD = /\b(?:FAIL|FAILED|failed|failing)\b|\bnot ok\b|[\u2717\u2715\u00d7\u2716]/;
// A stack frame or code location inside a failing test: `at fn (path:1:2)`, vitest `❯ path:1:2`, node:test `test at path:1:2`.
const FRAME = /^\s*(?:at\s|test at\s|[\u276f\u203a]\s)/;
const PASSING = /[\u2713\u2714]|\bPASS(?:ED)?\b/;
const TOKEN_SPLIT = /[\s()'"`,;<>{}|]+/;
const LOCATION_SUFFIX = /(?::\d+){1,2}$/;

/**
 * The failing test files a job log names, in order of first appearance, each with the log lines that name it. This reads the
 * stored log (not the model's window of it) and never asks a model: a path counts only if it is printed on a line that reports
 * a failure or sits in a stack frame, and only if it looks like a test file. Passing files in the same log are not matched.
 */
export function findFailingTests(log: readonly string[]): { tests: FailingTest[]; omitted: number } {
  const byPath = new Map<string, FailingTest>();
  log.forEach((raw, index) => {
    const text = cleanLogLine(raw);
    if (text === "" || PASSING.test(text)) return;
    const failure = FAILURE_WORD.test(text);
    const frame = FRAME.test(text);
    if (!failure && !frame) return;
    for (const token of text.split(TOKEN_SPLIT)) {
      const located = LOCATION_SUFFIX.test(token);
      if (!failure && !located) continue;
      const location = token.replace(LOCATION_SUFFIX, "");
      let end = location.length;
      while (end > 0 && ":.,".includes(location[end - 1] as string)) end -= 1;
      const path = repoPathFromLogToken(location.slice(0, end));
      if (path === null || !isCodePath(path) || !isTestPath(path)) continue;
      const entry = byPath.get(path) ?? { path, evidence: [], read: "not_read" as const };
      byPath.set(path, entry);
      if (entry.evidence.length < MAX_EVIDENCE_PER_TEST && !entry.evidence.some((item) => item.line === index + 1)) {
        entry.evidence.push({ line: index + 1, text });
      }
    }
  });
  const all = [...byPath.values()];
  return { tests: all.slice(0, MAX_FAILING_TESTS), omitted: Math.max(0, all.length - MAX_FAILING_TESTS) };
}
