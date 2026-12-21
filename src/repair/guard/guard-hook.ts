// Redline guard hook: the process Tirion starts for SessionStart, PreToolUse and PostToolUse (see settings.ts for the hook config).
// It reads the hook payload on stdin and answers with an exit code: 0 allows, 2 denies (and any failure to decide is a denial).
// usage (written by Redline, never by hand): node guard-hook.ts --root <worktree> --allow <repo-relative file>... --audit <jsonl> --nonce <hex>
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { appendAudit } from "./audit.ts";
import { handleHookEvent, type GuardPolicy } from "./guard-core.ts";

type Parsed = { policy: GuardPolicy; auditPath: string };

export function parseGuardArgs(args: readonly string[]): Parsed {
  const values = (flag: string): string[] => args.flatMap((arg, index) => (arg === flag && args[index + 1] !== undefined ? [args[index + 1] as string] : []));
  const [root] = values("--root");
  const [auditPath] = values("--audit");
  const [nonce] = values("--nonce");
  const editable = values("--allow");
  if (!root || !auditPath || !nonce || editable.length === 0) throw new Error("--root, --audit, --nonce and at least one --allow are required");
  if (!/^[0-9a-f]{16,64}$/.test(nonce)) throw new Error("--nonce must be 16-64 hex characters");
  return { policy: { root, editable, nonce }, auditPath };
}

function main(): void {
  let code = 2;
  try {
    const { policy, auditPath } = parseGuardArgs(process.argv.slice(2));
    const payload = JSON.parse(readFileSync(0, "utf8")) as unknown;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new Error("the hook payload is not an object");
    const outcome = handleHookEvent(payload as Record<string, unknown>, policy, (record) => appendAudit(auditPath, record));
    if (outcome.stderr) process.stderr.write(outcome.stderr);
    code = outcome.code;
  } catch (error) {
    process.stderr.write(`Redline guard error (fail closed): ${(error as Error).message}`);
    code = 2;
  }
  process.exit(code);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
