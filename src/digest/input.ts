import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename } from "node:path";
import { canonicalJson, compareCodeUnits, isRecord } from "../repair/util.ts";

export type RecordValue = Record<string, unknown>;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const knownEnvironmentValues = [...new Set(Object.values(process.env).filter((value): value is string => typeof value === "string" && value.length >= 8))]
  .sort((a, b) => b.length - a.length);

/** Never emit raw logs or environment values. This is a conservative filter, not a secret scanner. */
export function clean(value: unknown, limit = 1000): string {
  if (typeof value !== "string") return "";
  let text = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
  for (const secret of knownEnvironmentValues) text = text.split(secret).join("[redacted]");
  text = text.replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/gi, "[redacted]")
    .replace(/\b(authorization\s*[:=]\s*(?:bearer|basic|token)\s+)[^\s,;]+/gi, "$1[redacted]")
    .replace(/\b((?:[\w-]*(?:token|secret|password|passwd|api[_-]?key|credential|private[_-]?key)[\w-]*)\s*[:=]\s*)["']?[^\s,;"']+/gi, "$1[redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|AKIA[A-Z0-9]{16})\b/g, "[redacted]")
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, "$1?[redacted]")
    .replace(/\b[A-Za-z0-9_+/-]{40,}={0,2}\b/g, "[redacted]");
  return text.trim().slice(0, limit);
}

export const object = (value: unknown): RecordValue => isRecord(value) ? value : {};
export const string = (value: unknown): string | null => typeof value === "string" && value.trim() !== "" ? clean(value) : null;
export const number = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
export const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

/** Accept timestamps only when their original timezone is explicit. */
export function timestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|([+-])(\d{2}):?(\d{2}))$/i.exec(value);
  if (parts === null) return null;
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch)) return null;
  const offset = (parts[8] === "-" ? -1 : 1) * (Number(parts[9] ?? 0) * 60 + Number(parts[10] ?? 0));
  const local = new Date(epoch + offset * 60_000);
  if (local.getUTCFullYear() !== Number(parts[1]) || local.getUTCMonth() + 1 !== Number(parts[2]) || local.getUTCDate() !== Number(parts[3]) || local.getUTCHours() !== Number(parts[4]) || local.getUTCMinutes() !== Number(parts[5]) || local.getUTCSeconds() !== Number(parts[6] ?? 0)) return null;
  return new Date(epoch).toISOString();
}

/** Only original GitHub links, with no userinfo, query or fragment, are suitable for a shareable HTML report. */
export function githubUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com" || url.port || url.username || url.password || url.search || url.hash) return null;
    // GitHub Actions exposes this public origin as GITHUB_SERVER_URL.
    if (knownEnvironmentValues.some((secret) => secret !== url.origin && value.includes(secret))) return null;
    // Check decoded path segments individually; joining them would mistake normal long GitHub paths for opaque credentials.
    if (url.pathname.split("/").some((part) => { const decoded = decodeURIComponent(part); return clean(decoded, 4096) !== decoded; })) return null;
    return url.href;
  } catch { return null; }
}

function diagnosticPath(path: string): string {
  return clean(basename(path), 100) || "artifact";
}

/** Only regular files are opened; symlinked artifacts are not followed. */
export function readText(path: string, warnings: string[], missingIsWarning = false): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      warnings.push(`${diagnosticPath(path)} was skipped: not a regular file.`);
      return null;
    }
    if (stat.size > MAX_FILE_BYTES) {
      warnings.push(`${diagnosticPath(path)} exceeded the 32 MiB read limit; its evidence is unavailable.`);
      return null;
    }
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || missingIsWarning) warnings.push(`${diagnosticPath(path)} is missing or unreadable.`);
    return null;
  }
}

export function readJson(path: string, warnings: string[], missingIsWarning = false): RecordValue | null {
  const text = readText(path, warnings, missingIsWarning);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) return parsed;
  } catch { /* Report only the error, not untrusted file content. */ }
  warnings.push(`${diagnosticPath(path)} is malformed or incomplete JSON.`);
  return null;
}

export function readJsonLines(path: string, warnings: string[], missingIsWarning = false): RecordValue[] {
  const text = readText(path, warnings, missingIsWarning);
  if (text === null) return [];
  const result: RecordValue[] = [];
  const seen = new Set<string>();
  let malformed = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) { malformed++; continue; }
      const key = canonicalJson(parsed);
      if (!seen.has(key)) { seen.add(key); result.push(parsed); }
    } catch { malformed++; }
  }
  if (malformed) warnings.push(`${diagnosticPath(path)} has ${malformed} malformed or truncated JSONL record(s); those records were omitted.`);
  return result;
}

export function entries(path: string, warnings: string[], missingIsWarning = false): { name: string; directory: boolean; file: boolean }[] {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("not a directory");
    const found = readdirSync(path, { withFileTypes: true });
    if (found.some((entry) => entry.isSymbolicLink())) warnings.push(`${diagnosticPath(path)} contains symbolic links; they were not followed.`);
    return found
      .filter((entry) => !entry.isSymbolicLink())
      .map((entry) => ({ name: entry.name, directory: entry.isDirectory(), file: entry.isFile() }))
      .sort((a, b) => compareCodeUnits(a.name, b.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || missingIsWarning) warnings.push(`${diagnosticPath(path)} directory is missing or unreadable.`);
    return [];
  }
}
