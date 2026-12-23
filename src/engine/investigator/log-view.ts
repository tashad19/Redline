import type { Evidence, FailedCiRun } from "../types.ts";

/** Most log lines shown to the model: the tail, where CI failures are reported. Original line numbers are kept. */
export const MAX_LOG_LINES = 400;
export const MAX_LINE_CHARS = 400;
/**
 * Most characters of log text shown to the model, again counted from the tail. A local model reads its prompt at only 20-30
 * tokens per second on a laptop CPU (measured: 3,439 tokens took 132 s, and 7,886 took 377 s, before the first byte), and a
 * prompt that fills the context window leaves no room for the answer. Ten thousand characters is about 3,000 tokens of log,
 * which with the fixed instructions keeps a prompt near 4,500 tokens at most.
 */
export const MAX_LOG_CHARS = 10_000;
const MAX_CHANGED_FILES = 200;
const MAX_OTHER_JOBS = 10;
const MAX_TEXT_FIELD = 200;

export type PresentedLine = { line: number; text: string };
export type PresentedLog = {
  lines: PresentedLine[];
  /** Number of log lines before the first line shown (the window and the character budget both cut from the head). */
  omittedBefore: number;
  /** Ranges of original line numbers left out because they were routine runner output with nothing in them that looks like a problem. */
  collapsed: [number, number][];
};

// ANSI colour/cursor sequences are common in CI logs and would otherwise stop a verbatim quote from matching.
const ANSI_CSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/y;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

function stripAnsi(text: string): string {
  const parts: string[] = [];
  let offset = 0;
  let noMoreBel = false;
  for (;;) {
    const start = text.indexOf("\u001b", offset);
    if (start === -1) break;
    parts.push(text.slice(offset, start));
    ANSI_CSI.lastIndex = start;
    const csi = ANSI_CSI.exec(text);
    if (csi !== null) {
      offset = ANSI_CSI.lastIndex;
    } else if (text[start + 1] === "]" && !noMoreBel) {
      const end = text.indexOf("\u0007", start + 2);
      if (end !== -1) {
        offset = end + 1;
      } else {
        noMoreBel = true;
        parts.push(text[start] ?? "");
        offset = start + 1;
      }
    } else {
      parts.push(text[start] ?? "");
      offset = start + 1;
    }
  }
  parts.push(text.slice(offset));
  return parts.join("");
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function cleanLogLine(raw: string): string {
  return clip(stripAnsi(raw).replace(CONTROL, "").trimEnd(), MAX_LINE_CHARS);
}

const GROUP_START = "##[group]";
const GROUP_END = "##[endgroup]";
const POST_JOB = /^Post job cleanup\.?$/;
/** Text that means a stretch of log may be evidence. Anything that matches is always shown. */
const SIGNIFICANT = /error|fail|fatal|denied|exception|cannot|can't|unable|refused|not found|no such|timed? ?out|exit code|##\[(?:error|warning)\]/i;

/**
 * Leaves out what a diagnosis never needs and what costs the most to read: the bodies of `##[group]` blocks (runner image,
 * permissions, checkout, environment) and the post-job cleanup, unless something in them looks like a problem. A group's header
 * line stays, so each step's output is still labelled. The omitted line numbers are reported, and because the lines are removed
 * here, before the model sees them and before evidence is checked, nothing in them can be cited.
 */
function collapseRoutine(lines: PresentedLine[]): { lines: PresentedLine[]; dropped: Set<number> } {
  const dropped = new Set<number>();
  const kept: PresentedLine[] = [];
  let index = 0;
  while (index < lines.length) {
    const entry = lines[index] as PresentedLine;
    if (entry.text.startsWith(GROUP_START)) {
      const end = lines.findIndex((candidate, position) => position > index && candidate.text.trim() === GROUP_END);
      if (end !== -1) {
        const body = lines.slice(index + 1, end + 1);
        if (!SIGNIFICANT.test(entry.text) && !body.some((candidate) => SIGNIFICANT.test(candidate.text))) {
          kept.push(entry);
          for (const candidate of body) dropped.add(candidate.line);
          index = end + 1;
          continue;
        }
      }
    }
    kept.push(entry);
    index += 1;
  }
  const post = kept.findIndex((entry) => POST_JOB.test(entry.text.trim()));
  if (post === -1) return { lines: kept, dropped };
  const after = kept.slice(post + 1);
  const keepAfter = after.filter((entry) => SIGNIFICANT.test(entry.text));
  for (const entry of after) if (!keepAfter.includes(entry)) dropped.add(entry.line);
  return { lines: [...kept.slice(0, post + 1), ...keepAfter], dropped };
}

function toRanges(dropped: Set<number>): [number, number][] {
  const ranges: [number, number][] = [];
  for (const line of [...dropped].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last !== undefined && line === last[1] + 1) last[1] = line;
    else ranges.push([line, line]);
  }
  return ranges;
}

/** The exact log view the model is shown, and the only text evidence may be checked against. */
export function presentLog(log: readonly string[]): PresentedLog {
  const start = Math.max(0, log.length - MAX_LOG_LINES);
  const window = log.slice(start).map((text, offset) => ({ line: start + offset + 1, text: cleanLogLine(text) }));
  const { lines: routineFree, dropped } = collapseRoutine(window);

  // Keep the newest lines that fit the character budget (always at least the last one).
  let used = 0;
  let from = routineFree.length;
  while (from > 0) {
    const size = (routineFree[from - 1] as PresentedLine).text.length;
    if (used + size > MAX_LOG_CHARS && from < routineFree.length) break;
    used += size;
    from -= 1;
  }
  const shown = routineFree.slice(from);
  const firstShown = shown[0]?.line ?? start + 1;
  // Lines collapsed before the first shown line are already counted as omitted; only report the ones inside what is shown.
  return { lines: shown, omittedBefore: firstShown - 1, collapsed: toRanges(new Set([...dropped].filter((line) => line > firstShown))) };
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * Splits file claims into those whose path literally appears in a log line the model was shown and those that do not. Only the
 * first group is evidence; the second is a hint that nothing in the log backs.
 */
export function partitionSuspectedFiles(failure: FailedCiRun, suspectedFiles: readonly string[]): { supported: string[]; unsupported: string[] } {
  const haystack = presentLog(failure.failedJob.log).lines.map((entry) => normalizePath(entry.text));
  const supported: string[] = [];
  const unsupported: string[] = [];
  for (const file of suspectedFiles) {
    const wanted = normalizePath(file);
    (wanted !== "" && haystack.some((text) => text.includes(wanted)) ? supported : unsupported).push(file);
  }
  return { supported, unsupported };
}

/** Problems with evidence or file claims, or an empty list when every claim is backed by a line the model was shown. */
export function findEvidenceProblems(failure: FailedCiRun, evidence: readonly Evidence[], suspectedFiles: readonly string[]): string[] {
  const presented = presentLog(failure.failedJob.log);
  const byLine = new Map(presented.lines.map((entry) => [entry.line, entry.text]));
  const problems: string[] = [];

  for (const item of evidence) {
    const actual = byLine.get(item.line);
    if (actual === undefined) {
      problems.push(`evidence line ${item.line} is not one of the supplied log lines`);
    } else if (normalizeText(actual) !== normalizeText(item.text)) {
      problems.push(`evidence for line ${item.line} does not match that log line`);
    }
  }

  for (const file of partitionSuspectedFiles(failure, suspectedFiles).unsupported) {
    problems.push(`suspected file "${file}" does not appear in the supplied log`);
  }
  return problems;
}

/** Everything the model sees about the failure. All of it is untrusted, attacker-influenceable text. */
export function buildUntrustedDocument(failure: FailedCiRun): string {
  const presented = presentLog(failure.failedJob.log);
  const head = {
    repository: clip(failure.repository, MAX_TEXT_FIELD),
    pullRequest:
      failure.pullRequest === null
        ? null
        : {
            number: failure.pullRequest.number,
            title: clip(failure.pullRequest.title, MAX_TEXT_FIELD),
            author: clip(failure.pullRequest.author, MAX_TEXT_FIELD)
          },
    workflow: {
      name: clip(failure.workflow.name, MAX_TEXT_FIELD),
      attempt: failure.workflow.attempt,
      conclusion: failure.workflow.conclusion,
      event: failure.workflow.event === null ? null : clip(failure.workflow.event, MAX_TEXT_FIELD)
    },
    filesChangedByPullRequest: failure.changedFiles.slice(0, MAX_CHANGED_FILES).map((file) => clip(file, MAX_TEXT_FIELD)),
    filesChangedSource: failure.changedFilesSource
  };
  const job = {
    name: clip(failure.failedJob.name, MAX_TEXT_FIELD),
    failedStep: failure.failedJob.failedStep === null ? null : clip(failure.failedJob.failedStep, MAX_TEXT_FIELD),
    command: failure.failedJob.command === null ? null : clip(failure.failedJob.command, MAX_TEXT_FIELD),
    otherFailedJobs: failure.failedJob.otherFailedJobs.slice(0, MAX_OTHER_JOBS).map((name) => clip(name, MAX_TEXT_FIELD)),
    logLinesNotRetainedBeforeStart: failure.failedJob.logLinesNotRetained,
    logLinesOmittedBeforeFirstShown: presented.omittedBefore,
    logLinesLeftOutAsRoutineRunnerOutput: presented.collapsed
  };
  // The log goes one compact `{line, text}` entry per line. Pretty-printing every entry over four lines made the log more than
  // 80% whitespace in the prompt, and a local model pays for every token of it before it can start to answer. Each entry is
  // still a JSON string, so log text cannot break out of it. Both objects end in "\n}", which is replaced to append the log.
  const entries = presented.lines.map((entry) => JSON.stringify(entry)).join(",\n  ");
  const jobText = JSON.stringify(job, null, 1);
  const failedJob = `${jobText.slice(0, -2)},\n "log": [${entries === "" ? "" : `\n  ${entries}\n `}]\n}`;
  const headText = JSON.stringify(head, null, 1);
  const document = `${headText.slice(0, -2)},\n "failedJob": ${failedJob}\n}`;
  // Escaping "<" keeps untrusted text from imitating the markers that frame this document.
  return document.replaceAll("<", "\\u003c");
}
