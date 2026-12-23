import { normalizePath } from "../engine/investigator/log-view.ts";
import type { FailedCiRun } from "../engine/types.ts";
import { cleanText } from "../sonar/sanitize.ts";
import { scanImports, type ImportRef } from "./imports.ts";
import { isCandidatePath, isCodePath, isTestPath, safeRepoPath } from "./paths.ts";
import { resolveSpecifier } from "./resolve.ts";
import { findFailingTests } from "./seeds.ts";
import {
  RepositoryReadError,
  type FailingTest,
  type ImportEdge,
  type ImportLink,
  type Localization,
  type LocalizationCandidate,
  type LocalizationReason,
  type LocalizationStatus,
  type OtherRole,
  type RepositoryReader,
  type Relationship,
  type UnresolvedImport
} from "./types.ts";

/** Most files read from the repository for one failure (the failing tests and the modules they import). */
export const MAX_FILES_READ = 40;
/** Longest chain of imports followed from a failing test. */
export const MAX_CHAIN = 4;
export const MAX_FILE_CHARS = 300_000;
const MAX_LINKS_PER_CANDIDATE = 5;
const MAX_UNRESOLVED = 30;
const MAX_OTHER_FILES = 100;
const MAX_SPECIFIER = 200;

type Module = { state: "read"; blobSha: string | null; imports: ImportRef[] } | { state: "missing" } | { state: "unreadable" };

const RANK: Record<Relationship, number> = { direct_import: 0, indirect_import: 1, ambiguous_import: 2 };

function outcome(
  failure: FailedCiRun,
  status: LocalizationStatus,
  reason: LocalizationReason | null,
  detail: string | null,
  parts: Partial<Localization> = {}
): Localization {
  return {
    schemaVersion: 1,
    status,
    reason,
    detail: detail === null ? null : cleanText(detail, 300),
    commitSha: failure.commit.sha,
    failingTests: [],
    candidates: [],
    otherChangedFiles: [],
    unresolvedImports: [],
    limits: { filesRead: 0, budgetExhausted: false, failingTestsOmitted: 0, nonRelativeImportsSkipped: 0, unreadableFiles: 0 },
    ...parts
  };
}

/** Sample data names a repository and commit that do not exist, so nothing is looked up. */
export function localizationNotApplicable(failure: FailedCiRun): Localization {
  return outcome(failure, "not_applicable", "sample_data", "the failure is sample data, so no repository was read");
}

/** No repository access exists for this failure; the analysis could not run. This is not a finding that nothing is related. */
export function localizationUnavailable(failure: FailedCiRun, detail: string): Localization {
  return outcome(failure, "unavailable", "repository_unavailable", detail);
}

function relationshipOf(chain: readonly ImportEdge[]): Relationship {
  if (chain.some((edge) => edge.ambiguousWith.length > 0)) return "ambiguous_import";
  return chain.length === 1 ? "direct_import" : "indirect_import";
}

/**
 * Finds which files changed by the pull request are related to the failing tests, from the repository's own import statements.
 * Deterministic: the same repository state and log always give the same answer, and no model takes part. A relationship exists
 * only if every import in its chain was read from a file at the failing commit and resolved to a file that exists there.
 * Failing the repository reads is reported as `unavailable`; it is never turned into "nothing is related".
 */
export async function localizeFailure(failure: FailedCiRun, reader: RepositoryReader): Promise<Localization> {
  const { tests, omitted } = findFailingTests(failure.failedJob.log);
  if (tests.length === 0) return outcome(failure, "not_applicable", "no_failing_test_in_log", "the job log names no failing test file");

  const changed = new Set(failure.changedFiles.map(normalizePath).filter((path) => safeRepoPath(path) !== null));
  if (failure.changedFilesSource === "unavailable" || changed.size === 0) {
    return outcome(failure, "unavailable", "no_changed_files", "the files changed by this change are not known, so no test can be related to them", { failingTests: tests });
  }

  const limits = { filesRead: 0, budgetExhausted: false, failingTestsOmitted: omitted, nonRelativeImportsSkipped: 0, unreadableFiles: 0 };
  const unresolved: UnresolvedImport[] = [];
  const modules = new Map<string, Module>();
  const links = new Map<string, Map<string, ImportLink>>();
  const sha = failure.commit.sha;

  try {
    const listing = await reader.listFiles(sha);
    if (!listing.complete) {
      return outcome(failure, "unavailable", "repository_unavailable", "the repository's file list is too large to be read completely, so a missing file cannot be told from an unlisted one", { failingTests: tests });
    }
    const index = new Set(listing.paths);

    const load = async (path: string): Promise<Module | undefined> => {
      const known = modules.get(path);
      if (known !== undefined) return known;
      if (limits.filesRead >= MAX_FILES_READ) {
        limits.budgetExhausted = true;
        return undefined;
      }
      limits.filesRead += 1;
      let module: Module;
      try {
        const file = await reader.readFile(path, sha);
        if (file === null) module = { state: "missing" };
        else if (file.text.length > MAX_FILE_CHARS) throw new RepositoryReadError("file", "FILE_TOO_LARGE", "file too large");
        else module = { state: "read", blobSha: file.blobSha, imports: scanImports(file.text) };
      } catch (error) {
        if (!(error instanceof RepositoryReadError) || error.kind === "service") throw error;
        limits.unreadableFiles += 1;
        module = { state: "unreadable" };
      }
      modules.set(path, module);
      return module;
    };

    for (const test of tests) {
      if (!index.has(test.path)) {
        test.read = "missing";
        continue;
      }
      const module = await load(test.path);
      test.read = module?.state === "read" ? "read" : module?.state === "unreadable" ? "unreadable" : "missing";
    }
    const readable = tests.filter((test) => test.read === "read");
    if (readable.length === 0) {
      return outcome(failure, "unavailable", "failing_test_unreadable", "no failing test file named by the log could be read at the failing commit", { failingTests: tests, limits });
    }

    for (const test of readable) {
      const visited = new Set([test.path]);
      let frontier: { path: string; chain: ImportEdge[] }[] = [{ path: test.path, chain: [] }];
      while (frontier.length > 0) {
        const next: typeof frontier = [];
        for (const current of frontier) {
          if (current.chain.length >= MAX_CHAIN) continue;
          const module = await load(current.path);
          if (module?.state !== "read") continue;
          for (const ref of module.imports) {
            const resolution = resolveSpecifier(current.path, ref.specifier, index);
            if (resolution.kind === "not_relative") {
              limits.nonRelativeImportsSkipped += 1;
              continue;
            }
            if (resolution.kind === "unresolved") {
              if (unresolved.length < MAX_UNRESOLVED && !unresolved.some((item) => item.from === current.path && item.specifier === ref.specifier)) {
                unresolved.push({ from: current.path, specifier: cleanText(ref.specifier, MAX_SPECIFIER), line: ref.line, reason: resolution.reason });
              }
              continue;
            }
            for (const target of resolution.matches) {
              const edge: ImportEdge = {
                from: current.path,
                to: target,
                specifier: cleanText(ref.specifier, MAX_SPECIFIER),
                form: ref.form,
                line: ref.line,
                blobSha: module.blobSha,
                ambiguousWith: resolution.matches.filter((other) => other !== target)
              };
              const chain = [...current.chain, edge];
              if (changed.has(target) && isCandidatePath(target)) {
                const forCandidate = links.get(target) ?? new Map<string, ImportLink>();
                links.set(target, forCandidate);
                if (!forCandidate.has(test.path)) forCandidate.set(test.path, { testFile: test.path, chain });
              }
              if (isCodePath(target) && !visited.has(target)) {
                visited.add(target);
                next.push({ path: target, chain });
              }
            }
          }
        }
        frontier = next;
      }
    }
  } catch (error) {
    if (error instanceof RepositoryReadError) {
      return outcome(failure, "unavailable", "repository_unavailable", `${error.code}: ${error.message}`, { failingTests: tests });
    }
    throw error;
  }

  const candidates: LocalizationCandidate[] = [...links.entries()].map(([path, byTest]) => {
    const ordered = tests.flatMap((test) => byTest.get(test.path) ?? []).slice(0, MAX_LINKS_PER_CANDIDATE);
    const relationship = ordered.map((link) => relationshipOf(link.chain)).sort((a, b) => RANK[a] - RANK[b])[0] as Relationship;
    return { path, relationship, confirmed: relationship === "direct_import", links: ordered };
  });
  candidates.sort((a, b) => RANK[a.relationship] - RANK[b.relationship] || a.path.localeCompare(b.path));

  const candidatePaths = new Set(candidates.map((candidate) => candidate.path));
  const otherChangedFiles = [...changed]
    .filter((path) => !candidatePaths.has(path))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_OTHER_FILES)
    .map((path): { path: string; role: OtherRole } => ({ path, role: isTestPath(path) ? "test_file" : isCandidatePath(path) ? "unrelated" : "not_code" }));

  const parts = { failingTests: tests as FailingTest[], candidates, otherChangedFiles, unresolvedImports: unresolved, limits };
  return candidates.length > 0
    ? outcome(failure, "localized", null, null, parts)
    : outcome(failure, "no_candidates", "no_related_changed_file", "no changed source file is imported, directly or indirectly, by a failing test", parts);
}
