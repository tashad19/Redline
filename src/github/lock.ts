import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { ConfigurationError } from "../engine/errors.ts";

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as { code?: unknown }).code === "EPERM";
  }
}

/**
 * Takes an exclusive lock so two watchers cannot investigate the same repository at once. The lock file holds the owner's
 * pid; a lock left behind by a process that was killed is detected (the pid is gone) and taken over, which is exactly what
 * crash recovery needs.
 */
export function acquireLock(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, "wx");
      try {
        writeSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          if (readFileSync(path, "utf8").trim() === String(process.pid)) rmSync(path, { force: true });
        } catch {
          // Already gone.
        }
      };
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
    }
    let owner = Number.NaN;
    try {
      owner = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
    } catch {
      continue; // The lock vanished between the two calls; try again.
    }
    if (Number.isInteger(owner) && processAlive(owner)) {
      throw new ConfigurationError(`another Redline watcher (pid ${owner}) is already working on this repository; stop it first, or delete ${path} if it is stale`);
    }
    rmSync(path, { force: true });
  }
  throw new ConfigurationError(`could not take the watcher lock ${path}`);
}
