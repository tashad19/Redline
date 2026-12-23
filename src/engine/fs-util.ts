import { closeSync, constants, fsyncSync, lstatSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { pathWithin } from "./safe-path.ts";

/** Writes through a temp file and renames it, so a kill mid-write leaves the previous file whole. */
export function writeFileAtomic(path: string, data: string): void {
  const temp = `${path}.tmp`;
  pathWithin(dirname(path), temp);
  try {
    if (lstatSync(temp).isSymbolicLink()) throw new Error("temporary file must not be a symbolic link");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o666);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}
