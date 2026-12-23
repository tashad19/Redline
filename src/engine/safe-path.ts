import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class PathBoundaryError extends Error {
  constructor() {
    super("run data path must remain within the allowed directory");
    this.name = "PathBoundaryError";
  }
}

function canonicalPath(path: string): string {
  let existing = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      lstatSync(existing);
      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
  return join(realpathSync(existing), ...missing);
}

export function pathWithin(base: string, path: string): string {
  const root = canonicalPath(base);
  const target = canonicalPath(path);
  const remainder = relative(root, target);
  if (remainder === ".." || remainder.startsWith(`..${sep}`) || isAbsolute(remainder)) {
    throw new PathBoundaryError();
  }
  return target;
}
