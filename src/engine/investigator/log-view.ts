import type { Evidence, FailedCiRun } from "../types.ts";

/** Most log lines shown to the model: the tail, where CI failures are reported. Original line numbers are kept. */
export const MAX_LOG_LINES = 400;
export const MAX_LINE_CHARS = 400;
const MAX_CHANGED_FILES = 200;
const MAX_OTHER_JOBS = 10;
const MAX_TEXT_FIELD = 200;

export type PresentedLine = { line: number; text: string };
export type PresentedLog = { lines: PresentedLine[]; omittedBefore: number };

// ANSI colour/cursor sequences are common in CI logs and would otherwise stop a verbatim quote from matching.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function cleanLogLine(raw: string): string {
  return clip(raw.replace(ANSI, "").replace(CONTROL, "").trimEnd(), MAX_LINE_CHARS);
}

/** The exact log view the model is shown, and the only text evidence may be checked against. */
export function presentLog(log: readonly string[]): PresentedLog {
  const start = Math.max(0, log.length - MAX_LOG_LINES);
  return {
    omittedBefore: start,
    lines: log.slice(start).map((text, offset) => ({ line: start + offset + 1, text: cleanLogLine(text) }))
  };
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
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

  const haystack = presented.lines.map((entry) => normalizePath(entry.text));
  for (const file of suspectedFiles) {
    const wanted = normalizePath(file);
    if (wanted === "" || !haystack.some((text) => text.includes(wanted))) {
      problems.push(`suspected file "${file}" does not appear in the supplied log`);
    }
  }
  return problems;
}

/** Everything the model sees about the failure. All of it is untrusted, attacker-influenceable text. */
export function buildUntrustedDocument(failure: FailedCiRun): string {
  const presented = presentLog(failure.failedJob.log);
  const document = {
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
    failedJob: {
      name: clip(failure.failedJob.name, MAX_TEXT_FIELD),
      failedStep: failure.failedJob.failedStep === null ? null : clip(failure.failedJob.failedStep, MAX_TEXT_FIELD),
      command: failure.failedJob.command === null ? null : clip(failure.failedJob.command, MAX_TEXT_FIELD),
      otherFailedJobs: failure.failedJob.otherFailedJobs.slice(0, MAX_OTHER_JOBS).map((name) => clip(name, MAX_TEXT_FIELD)),
      logLinesNotRetainedBeforeStart: failure.failedJob.logLinesNotRetained,
      logLinesOmittedBeforeFirstShown: presented.omittedBefore,
      log: presented.lines
    },
    filesChangedByPullRequest: failure.changedFiles.slice(0, MAX_CHANGED_FILES).map((file) => clip(file, MAX_TEXT_FIELD)),
    filesChangedSource: failure.changedFilesSource
  };
  // JSON escaping keeps log text from breaking out of its string; escaping "<" also keeps it from imitating the markers.
  return JSON.stringify(document, null, 1).replaceAll("<", "\\u003c");
}
