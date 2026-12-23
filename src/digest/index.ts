import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectNightDigest } from "./collect.ts";
import { renderNightDigest } from "./render.ts";

/** Generate a standalone digest without modifying any input artifacts. */
export function writeNightDigest(runsDir: string): string {
  const root = lstatSync(runsDir);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("the runs directory must be an existing regular directory");
  const output = join(runsDir, "night-digest.html");
  try {
    const existing = lstatSync(output);
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error("night-digest.html must be a regular file, not a link or directory");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const html = renderNightDigest(collectNightDigest(runsDir));
  const temp = join(runsDir, `.night-digest-${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = openSync(temp, "wx", 0o600);
    created = true;
    try { writeFileSync(fd, html, "utf8"); } finally { closeSync(fd); }
    renameSync(temp, output);
    created = false;
  } finally {
    if (created) unlinkSync(temp);
  }
  return output;
}
