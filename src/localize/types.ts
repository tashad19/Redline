/**
 * Test-to-source localization: which files changed by a pull request are related to a failing test, established from the
 * repository's own import statements and never from a model.
 */

export const LOCALIZATION_STATUSES = ["localized", "no_candidates", "unavailable", "not_applicable"] as const;
/** `localized`: at least one changed source file is related to a failing test. `no_candidates`: the analysis ran and found none. */
export type LocalizationStatus = (typeof LOCALIZATION_STATUSES)[number];

export const LOCALIZATION_REASONS = [
  "sample_data",
  "no_failing_test_in_log",
  "no_changed_files",
  "repository_unavailable",
  "failing_test_unreadable",
  "no_related_changed_file"
] as const;
export type LocalizationReason = (typeof LOCALIZATION_REASONS)[number];

export const IMPORT_FORMS = ["import", "export_from", "require", "dynamic_import"] as const;
export type ImportForm = (typeof IMPORT_FORMS)[number];

/**
 *  - `direct_import`: a failing test itself imports the changed file through one unambiguous import. Confirmed.
 *  - `indirect_import`: reachable only through other modules. A candidate, never confirmed.
 *  - `ambiguous_import`: some import on the way could mean more than one file. A candidate, never confirmed.
 */
export const RELATIONSHIPS = ["direct_import", "indirect_import", "ambiguous_import"] as const;
export type Relationship = (typeof RELATIONSHIPS)[number];

/** Why a changed file is not a candidate. A test file is never an implementation candidate. */
export const OTHER_ROLES = ["test_file", "not_code", "unrelated"] as const;
export type OtherRole = (typeof OTHER_ROLES)[number];

export const TEST_READ_STATES = ["read", "missing", "unreadable", "not_read"] as const;
export type TestReadState = (typeof TEST_READ_STATES)[number];

/** A line of the job log, numbered as in the stored log (1-based). */
export type LogLine = { line: number; text: string };

/** A failing test file named by the job log, with the log lines that name it. */
export type FailingTest = { path: string; evidence: LogLine[]; read: TestReadState };

/** One import statement that was read from a file of the repository at the failing commit. */
export type ImportEdge = {
  from: string;
  to: string;
  /** The specifier exactly as written (bounded). */
  specifier: string;
  form: ImportForm;
  /** Line of the statement in `from`. */
  line: number;
  /** Git blob SHA of `from`, so the file that was read can be identified again. */
  blobSha: string | null;
  /** Other files the same specifier could equally mean. Empty when the import is unambiguous. */
  ambiguousWith: string[];
};

/** How one failing test reaches one changed file: the chain of import statements from the test to the file. */
export type ImportLink = { testFile: string; chain: ImportEdge[] };

export type LocalizationCandidate = {
  path: string;
  relationship: Relationship;
  /** True only for a `direct_import`. An unconfirmed candidate is information for a human, never scope for a repair. */
  confirmed: boolean;
  links: ImportLink[];
};

export type UnresolvedImport = { from: string; specifier: string; line: number; reason: "not_found" | "outside_repository" | "unsafe_path" };

export type LocalizationLimits = {
  filesRead: number;
  /** The read budget ran out, so indirect relationships beyond it may be missing. */
  budgetExhausted: boolean;
  failingTestsOmitted: number;
  /** Package or alias imports (not relative) that were not followed. */
  nonRelativeImportsSkipped: number;
  unreadableFiles: number;
};

export type Localization = {
  schemaVersion: 1;
  status: LocalizationStatus;
  reason: LocalizationReason | null;
  detail: string | null;
  /** The commit whose files were read. */
  commitSha: string;
  failingTests: FailingTest[];
  candidates: LocalizationCandidate[];
  /** Changed files that are not candidates, and why. */
  otherChangedFiles: { path: string; role: OtherRole }[];
  unresolvedImports: UnresolvedImport[];
  limits: LocalizationLimits;
};

/** What a repository reader returns for a file. */
export type SourceFile = { text: string; blobSha: string | null };

/** `file`: this one file cannot be used (too large, not inline). `service`: the repository cannot be read reliably, so no claim is safe. */
export class RepositoryReadError extends Error {
  readonly kind: "file" | "service";
  readonly code: string;

  constructor(kind: "file" | "service", code: string, message: string) {
    super(message);
    this.name = "RepositoryReadError";
    this.kind = kind;
    this.code = code;
  }
}

/** Read-only access to the repository at one commit. The GitHub implementation issues GET requests only. */
export type RepositoryReader = {
  /** Every file path at the commit. `complete` is false when the listing was cut short, which makes absence unprovable. */
  listFiles(commitSha: string): Promise<{ paths: string[]; complete: boolean }>;
  /** The file's text, or `null` when no such regular file exists at that commit. */
  readFile(path: string, commitSha: string): Promise<SourceFile | null>;
};
