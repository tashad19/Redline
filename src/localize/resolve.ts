import { posix } from "node:path";
import { safeRepoPath } from "./paths.ts";

export type FileIndex = { has(path: string): boolean };

export type Resolution =
  | { kind: "not_relative" }
  | { kind: "unresolved"; reason: "not_found" | "outside_repository" | "unsafe_path" }
  /** `matches` are every existing file the specifier could mean, in TypeScript's order of preference. More than one is ambiguous. */
  | { kind: "resolved"; matches: string[] };

// TypeScript's convention for ESM: a `.js` specifier names the compiled output of a `.ts` source.
const SOURCE_FOR: Record<string, readonly string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
const APPENDED = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const INDEX = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export const isRelativeSpecifier = (specifier: string): boolean => specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");

/**
 * Resolves a relative import against the files that exist at the commit. Only relative specifiers are followed: a package name
 * or a path alias (`@/x`, `~/x`) cannot be resolved without the project's own configuration, and guessing would invent a
 * relationship. The result is every file the specifier could mean, so an ambiguity stays visible instead of being resolved arbitrarily.
 */
export function resolveSpecifier(fromFile: string, specifier: string, index: FileIndex): Resolution {
  if (!isRelativeSpecifier(specifier)) return { kind: "not_relative" };
  const clean = specifier.split(/[?#]/)[0] as string;
  const normalized = posix.normalize(posix.join(posix.dirname(fromFile), clean));
  const joined = normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
  if (joined === ".." || joined.startsWith("../") || joined.startsWith("/")) return { kind: "unresolved", reason: "outside_repository" };
  const root = joined === "." || joined === "";
  if (!root && safeRepoPath(joined) === null) return { kind: "unresolved", reason: "unsafe_path" };

  const candidates: string[] = [];
  if (!root) {
    const ext = posix.extname(joined);
    const sources = SOURCE_FOR[ext];
    if (sources !== undefined) {
      const stem = joined.slice(0, -ext.length);
      candidates.push(...sources.map((extension) => `${stem}${extension}`), joined);
    } else {
      candidates.push(joined, ...APPENDED.map((extension) => `${joined}${extension}`));
    }
  }
  const prefix = root ? "index" : `${joined}/index`;
  candidates.push(...INDEX.map((extension) => `${prefix}${extension}`));

  const matches = [...new Set(candidates.filter((candidate) => index.has(candidate)))];
  return matches.length === 0 ? { kind: "unresolved", reason: "not_found" } : { kind: "resolved", matches };
}
