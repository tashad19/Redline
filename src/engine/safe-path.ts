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

function containedRelative(root: string, target: string): string {
  const remainder = relative(root, target);
  if (remainder === ".." || remainder.startsWith(`..${sep}`) || isAbsolute(remainder)) {
    throw new PathBoundaryError();
  }
  return remainder;
}

export function pathWithin(base: string, path: string): string {
  const remainder = containedRelative(resolve(base), resolve(path));
  const root = canonicalPath(base);
  let target = root;
  for (const part of remainder.split(sep).filter(Boolean)) {
    const candidate = join(target, part);
    try {
      lstatSync(candidate);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      target = candidate;
      continue;
    }
    target = realpathSync(candidate);
    containedRelative(root, target);
  }
  return target;
}
