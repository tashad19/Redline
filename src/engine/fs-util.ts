import { closeSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";

/** Writes through a temp file and renames it, so a kill mid-write leaves the previous file whole. */
export function writeFileAtomic(path: string, data: string): void {
  const temp = `${path}.tmp`;
  const fd = openSync(temp, "w");
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}
