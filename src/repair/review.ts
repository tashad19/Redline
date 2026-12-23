import { createServer, type IncomingMessage, type Server } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../engine/fs-util.ts";
import { pathWithin } from "../engine/safe-path.ts";
import { latestAttemptPointer, PROPOSAL_FORMAT, repairAttemptsDir, type RepairProposal } from "./direct-run.ts";
import { renderProposalHtml, renderProposalMarkdown, type RecordedDecision } from "./proposal-report.ts";
import { sha256Hex, canonicalJson, isRecord } from "./util.ts";

export class ReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewError";
  }
}

export const decisionPath = (attemptDir: string): string => pathWithin(attemptDir, join(attemptDir, "decision.json"));

/** Reads a proposal and refuses anything that is not a Redline repair proposal. */
export function readProposal(path: string): RepairProposal {
  if (!existsSync(path)) throw new ReviewError(`no repair proposal at ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ReviewError(`proposal ${path} is not valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(parsed) || parsed.format !== PROPOSAL_FORMAT || parsed.version !== 1) throw new ReviewError(`${path} is not a Redline repair proposal`);
  return parsed as unknown as RepairProposal;
}

/** The proposal of the newest repair attempt of a run. */
export function latestProposalPath(runDir: string): string {
  const pointer = latestAttemptPointer(runDir);
  if (!existsSync(pointer)) throw new ReviewError(`run has no repair attempt yet (missing ${pointer})`);
  const parsed: unknown = JSON.parse(readFileSync(pointer, "utf8"));
  if (!isRecord(parsed) || typeof parsed.proposal !== "string") throw new ReviewError("the latest-attempt pointer is malformed");
  return pathWithin(repairAttemptsDir(runDir), parsed.proposal);
}

export function readDecision(attemptDir: string): RecordedDecision {
  const path = decisionPath(attemptDir);
  if (!existsSync(path)) return null;
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed) || (parsed.decision !== "approved" && parsed.decision !== "rejected") || typeof parsed.decidedAt !== "string") throw new ReviewError(`${path} is not a valid decision record`);
  return { decision: parsed.decision, decidedAt: parsed.decidedAt, note: typeof parsed.note === "string" ? parsed.note : "" };
}

/** Renders the static report files beside the proposal. The HTML's buttons stay inactive until it is opened through the review server. */
export function writeProposalArtifacts(proposalPath: string): { html: string; markdown: string } {
  const proposal = readProposal(proposalPath);
  const dir = dirname(proposalPath);
  const html = join(dir, "proposal.html");
  const markdown = join(dir, "proposal.md");
  writeFileAtomic(html, renderProposalHtml(proposal, { live: false, decision: readDecision(dir) }));
  writeFileAtomic(markdown, renderProposalMarkdown(proposal));
  return { html, markdown };
}

/**
 * Records a human decision, once. Approval is refused unless the proposal is `ready_for_review`; a rejection is always allowed.
 * The record is bound to the proposal's digest. It applies, commits, pushes and merges nothing.
 */
export function recordDecision(proposalPath: string, decision: "approved" | "rejected", note: string, now: Date = new Date()): { path: string; record: RecordedDecision } {
  const proposal = readProposal(proposalPath);
  const dir = dirname(proposalPath);
  if (decision === "approved" && proposal.readiness !== "ready_for_review") throw new ReviewError(`this proposal is "${proposal.readiness}", so it cannot be approved`);
  if (decision !== "approved" && decision !== "rejected") throw new ReviewError("a decision is either approved or rejected");
  const path = decisionPath(dir);
  const record = { decision, decidedAt: now.toISOString(), note: note.slice(0, 500) };
  const body = { format: "redline-repair-decision", version: 1, runId: proposal.runId, repairId: proposal.repairId, planDigest: proposal.planDigest, proposalSha256: sha256Hex(canonicalJson(proposal)), ...record, applied: false };
  try {
    writeFileSync(path, JSON.stringify(body, null, 2), { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ReviewError("a decision was already recorded for this repair attempt; it cannot be changed");
    throw error;
  }
  writeProposalArtifacts(proposalPath);
  return { path, record };
}

const readBody = (request: IncomingMessage, limit = 4096): Promise<string> =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new ReviewError("request body too large"));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

/**
 * A loopback-only page for one proposal. A random token is required for the page and for every decision, the Host and Origin
 * headers must name the loopback address and port (against DNS rebinding and cross-site posts), and nothing here can write
 * anywhere but the decision record.
 */
export function startReviewServer(options: { proposalPath: string; port?: number }): Promise<{ url: string; close: () => Promise<void>; server: Server }> {
  const token = randomBytes(24).toString("hex");
  const attemptDir = dirname(options.proposalPath);
  readProposal(options.proposalPath);
  return new Promise((resolve, reject) => {
    let port = 0;
    const hostOk = (request: IncomingMessage): boolean => request.headers.host === `127.0.0.1:${port}` || request.headers.host === `localhost:${port}`;
    const tokenOk = (value: string | undefined): boolean => {
      const a = Buffer.from(value ?? "");
      const b = Buffer.from(token);
      return a.length === b.length && timingSafeEqual(a, b);
    };
    const server = createServer((request, response) => {
      const send = (status: number, type: string, body: string): void => {
        response.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'" });
        response.end(body);
      };
      void (async () => {
        try {
          if (!hostOk(request)) return send(403, "text/plain", "bad host");
          const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
          if (request.method === "GET" && url.pathname === "/") {
            if (!tokenOk(url.searchParams.get("t") ?? undefined)) return send(403, "text/plain", "missing or wrong token");
            return send(200, "text/html; charset=utf-8", renderProposalHtml(readProposal(options.proposalPath), { live: true, token, decision: readDecision(attemptDir) }));
          }
          if (request.method === "POST" && url.pathname === "/decision") {
            const origin = request.headers.origin;
            if (origin !== undefined && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return send(403, "application/json", JSON.stringify({ error: "bad origin" }));
            if (!tokenOk(request.headers["x-redline-token"] as string | undefined)) return send(403, "application/json", JSON.stringify({ error: "bad token" }));
            const body: unknown = JSON.parse(await readBody(request));
            if (!isRecord(body) || (body.decision !== "approved" && body.decision !== "rejected")) return send(400, "application/json", JSON.stringify({ error: "decision must be approved or rejected" }));
            const { record } = recordDecision(options.proposalPath, body.decision, typeof body.note === "string" ? body.note : "");
            return send(200, "application/json", JSON.stringify(record));
          }
          return send(404, "text/plain", "not found");
        } catch (error) {
          return send(error instanceof ReviewError ? 409 : 500, "application/json", JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      })();
    });
    server.on("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      const address = server.address();
      port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/?t=${token}`,
        server,
        close: () => new Promise<void>((done) => server.close(() => done()))
      });
    });
  });
}
