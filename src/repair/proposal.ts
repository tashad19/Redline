import { TextDecoder } from "node:util";
import { normalizeRepoPath } from "./paths.ts";
import { authorizeScope, isWorkerProtectedPath } from "./policy.ts";
import { isRecord } from "./util.ts";

const MAX_CONTENT_BYTES = 1024 * 1024;
const MAX_FRAME_BYTES = Math.ceil(MAX_CONTENT_BYTES / 3) * 4 + 1024;
const DIGEST = /^[0-9a-f]{64}$/;
const PROPOSAL_ID = /^[0-9a-f]{32}$/;
const SOURCE_EXTENSION = /\.[cm]?[jt]sx?$/i;
const DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[ .]|$)/i;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type ProposalBaseline = { path: string; sha256: string };
export type ReplacementProposal = {
  version: 1;
  id: string;
  path: string;
  baselineSha256: string;
  content: Buffer;
};

export class ProposalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalError";
  }
}

export const MAX_PROPOSAL_CONTENT_BYTES = MAX_CONTENT_BYTES;

/**
 * Parses one bounded replacement frame without consulting any baseline. Every field is untrusted: the path is only checked for
 * being a well-formed, unprotected source path, and the digest only for being well formed. Nothing here is an authorization.
 */
export function parseProposalFrame(frame: Uint8Array): ReplacementProposal {
  if (!(frame instanceof Uint8Array) || frame.byteLength === 0 || frame.byteLength > MAX_FRAME_BYTES) {
    throw new ProposalError("proposal frame is empty or exceeds the size limit");
  }
  let text: string;
  let parsed: unknown;
  try {
    text = decoder.decode(frame);
    parsed = JSON.parse(text);
  } catch {
    throw new ProposalError("proposal frame must be valid UTF-8 JSON");
  }
  if (!isRecord(parsed) || parsed.version !== 1 || typeof parsed.id !== "string" || !PROPOSAL_ID.test(parsed.id) ||
      typeof parsed.path !== "string" || typeof parsed.baselineSha256 !== "string" || !DIGEST.test(parsed.baselineSha256) ||
      typeof parsed.contentBase64 !== "string") {
    throw new ProposalError("proposal has invalid fields");
  }
  const canonical = JSON.stringify({
    version: 1,
    id: parsed.id,
    path: parsed.path,
    baselineSha256: parsed.baselineSha256,
    contentBase64: parsed.contentBase64
  });
  if (text !== canonical) throw new ProposalError("proposal is not in the exact canonical frame format");
  try {
    normalizeRepoPath(parsed.path);
    authorizeScope([parsed.path]);
  } catch {
    throw new ProposalError("proposal path is invalid or protected");
  }
  if (isWorkerProtectedPath(parsed.path.toLowerCase()) ||
      parsed.path.split("/").some((segment) => DEVICE_NAME.test(segment)) ||
      !SOURCE_EXTENSION.test(parsed.path)) {
    throw new ProposalError("proposal path is protected or is not an allowed source file");
  }
  const content = Buffer.from(parsed.contentBase64, "base64");
  if (content.length === 0 || content.length > MAX_CONTENT_BYTES || content.toString("base64") !== parsed.contentBase64) {
    throw new ProposalError("replacement content is empty, oversized, or not canonical base64");
  }
  try {
    decoder.decode(content);
  } catch {
    throw new ProposalError("replacement must be valid UTF-8 text");
  }
  if (content.includes(0)) throw new ProposalError("replacement must not contain NUL bytes");
  return { version: 1, id: parsed.id, path: parsed.path, baselineSha256: parsed.baselineSha256, content };
}

/** Frames one replacement the way a worker (or the supervisor's harvest) would submit it. */
export function encodeProposalFrame(input: { id: string; path: string; baselineSha256: string; content: Uint8Array }): Buffer {
  return Buffer.from(JSON.stringify({
    version: 1,
    id: input.id,
    path: input.path,
    baselineSha256: input.baselineSha256,
    contentBase64: Buffer.from(input.content).toString("base64")
  }));
}

/**
 * Parses a frame against caller-supplied baseline metadata. This is preflight only: neither the baseline nor the caller is
 * authenticated, no file is opened, and a successful result does not authorize or apply a write.
 */
export function preflightReplacement(frame: Uint8Array, baseline: ProposalBaseline): ReplacementProposal {
  if (typeof baseline !== "object" || baseline === null || typeof baseline.path !== "string" ||
      typeof baseline.sha256 !== "string" || !DIGEST.test(baseline.sha256)) {
    throw new ProposalError("trusted baseline metadata is invalid");
  }
  const proposal = parseProposalFrame(frame);
  try {
    normalizeRepoPath(baseline.path);
    authorizeScope([baseline.path]);
  } catch {
    throw new ProposalError("proposal or baseline path is invalid or protected");
  }
  if (proposal.path !== baseline.path) throw new ProposalError("proposal path does not exactly match the baseline path");
  if (proposal.baselineSha256 !== baseline.sha256) throw new ProposalError("proposal baseline does not match");
  return proposal;
}
