import { createPrivateKey, generateKeyPairSync, randomBytes, sign, createHash, X509Certificate, type KeyObject } from "node:crypto";

/**
 * A minimal, dependency-free X.509 generator for the per-repair gateway PKI. It exists so the worker can be told to trust one
 * short-lived private CA (through TIRION_CA_BUNDLE) whose key never leaves the supervisor's memory and which is constrained to the
 * gateway's own DNS names, rather than to trust anything installed system-wide.
 *
 * ECDSA P-256 with SHA-256 only. This is not a general certificate library: it writes exactly the profile the gateway needs.
 */
const OID = {
  ecdsaSha256: "1.2.840.10045.4.3.2",
  commonName: "2.5.4.3",
  basicConstraints: "2.5.29.19",
  keyUsage: "2.5.29.15",
  extKeyUsage: "2.5.29.37",
  subjectAltName: "2.5.29.17",
  subjectKeyId: "2.5.29.14",
  authorityKeyId: "2.5.29.35",
  nameConstraints: "2.5.29.30",
  serverAuth: "1.3.6.1.5.5.7.3.1"
};

const concat = (parts: Buffer[]): Buffer => Buffer.concat(parts);
function lengthBytes(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let value = length; value > 0; value = Math.floor(value / 256)) bytes.unshift(value & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, body: Buffer): Buffer => concat([Buffer.from([tag]), lengthBytes(body.length), body]);
const seq = (...items: Buffer[]): Buffer => tlv(0x30, concat(items));
const oid = (dotted: string): Buffer => {
  const parts = dotted.split(".").map(Number);
  const bytes: number[] = [(parts[0] as number) * 40 + (parts[1] as number)];
  for (const part of parts.slice(2)) {
    const chunk: number[] = [part & 0x7f];
    for (let rest = Math.floor(part / 128); rest > 0; rest = Math.floor(rest / 128)) chunk.unshift((rest & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
};
const integer = (value: Buffer): Buffer => {
  let bytes = value;
  while (bytes.length > 1 && bytes[0] === 0 && (bytes[1] as number) < 0x80) bytes = bytes.subarray(1);
  if ((bytes[0] as number) >= 0x80) bytes = concat([Buffer.from([0]), bytes]);
  return tlv(0x02, bytes);
};
const smallInt = (value: number): Buffer => integer(Buffer.from([value]));
const boolTrue = (): Buffer => tlv(0x01, Buffer.from([0xff]));
const octets = (body: Buffer): Buffer => tlv(0x04, body);
const utf8 = (text: string): Buffer => tlv(0x0c, Buffer.from(text, "utf8"));
const bitString = (body: Buffer, unusedBits: number): Buffer => tlv(0x03, concat([Buffer.from([unusedBits]), body]));
const ia5 = (tag: number, text: string): Buffer => tlv(tag, Buffer.from(text, "ascii"));

function timeValue(date: Date): Buffer {
  const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
  const year = date.getUTCFullYear();
  const rest = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return year < 2050 ? tlv(0x17, Buffer.from(`${pad(year % 100)}${rest}`, "ascii")) : tlv(0x18, Buffer.from(`${pad(year, 4)}${rest}`, "ascii"));
}

const name = (commonName: string): Buffer => seq(tlv(0x31, seq(oid(OID.commonName), utf8(commonName))));
const algorithm = (): Buffer => seq(oid(OID.ecdsaSha256));
const extension = (id: string, critical: boolean, value: Buffer): Buffer => seq(oid(id), ...(critical ? [boolTrue()] : []), octets(value));
const keyId = (spki: Buffer): Buffer => createHash("sha256").update(spki).digest().subarray(0, 20);

function serialNumber(): Buffer {
  const bytes = randomBytes(16);
  bytes[0] = (bytes[0] as number) & 0x7f;
  if (bytes[0] === 0) bytes[0] = 0x01;
  return integer(bytes);
}

const pem = (label: string, der: Buffer): string => `-----BEGIN ${label}-----\n${(der.toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END ${label}-----\n`;

type Issuer = { name: string; key: KeyObject; keyId: Buffer };

function certificate(input: { subject: string; spki: Buffer; issuer: Issuer; notBefore: Date; notAfter: Date; extensions: Buffer[] }): Buffer {
  const tbs = seq(
    tlv(0xa0, smallInt(2)),
    serialNumber(),
    algorithm(),
    name(input.issuer.name),
    seq(timeValue(input.notBefore), timeValue(input.notAfter)),
    name(input.subject),
    input.spki,
    tlv(0xa3, seq(...input.extensions))
  );
  const signature = sign("sha256", tbs, { key: input.issuer.key, dsaEncoding: "der" });
  return seq(tbs, algorithm(), bitString(signature, 0));
}

const spkiOf = (publicKey: KeyObject): Buffer => publicKey.export({ type: "spki", format: "der" });

const DNS_NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const isPlainDnsName = (value: string): boolean => DNS_NAME.test(value);

export type IssuedLeaf = { certificatePem: string; privateKeyPem: string; dnsNames: string[]; notAfter: Date };

export class GatewayCa {
  readonly certificatePem: string;
  readonly permittedDomain: string;
  readonly notBefore: Date;
  readonly notAfter: Date;
  readonly #issuer: Issuer;

  private constructor(issuer: Issuer, certificatePem: string, permittedDomain: string, notBefore: Date, notAfter: Date) {
    this.#issuer = issuer;
    this.certificatePem = certificatePem;
    this.permittedDomain = permittedDomain;
    this.notBefore = notBefore;
    this.notAfter = notAfter;
  }

  /**
   * Creates a CA whose only valid subtree is `permittedDomain`. A verifier that enforces name constraints will refuse any
   * certificate this CA signs for another name, so a leaked CA certificate cannot vouch for real sites. The private key exists
   * only in this object's memory and is never exported.
   */
  static create(input: { commonName: string; permittedDomain: string; now?: Date; lifetimeMs?: number }): GatewayCa {
    if (!isPlainDnsName(input.permittedDomain)) throw new Error("the permitted domain is not a plain DNS name");
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const spki = spkiOf(publicKey);
    const now = input.now ?? new Date();
    const notBefore = new Date(now.getTime() - 5 * 60_000);
    const notAfter = new Date(now.getTime() + (input.lifetimeMs ?? 24 * 3_600_000));
    const issuer: Issuer = { name: input.commonName, key: privateKey, keyId: keyId(spki) };
    const constraints = seq(tlv(0xa0, seq(ia5(0x82, input.permittedDomain))));
    const der = certificate({
      subject: input.commonName,
      spki,
      issuer,
      notBefore,
      notAfter,
      extensions: [
        extension(OID.basicConstraints, true, seq(boolTrue(), smallInt(0))),
        extension(OID.keyUsage, true, bitString(Buffer.from([0x06]), 1)),
        extension(OID.subjectKeyId, false, octets(issuer.keyId)),
        extension(OID.nameConstraints, true, constraints)
      ]
    });
    return new GatewayCa(issuer, pem("CERTIFICATE", der), input.permittedDomain, notBefore, notAfter);
  }

  /** Issues a server certificate for exact DNS names inside the permitted domain. */
  issueServerCertificate(dnsNames: readonly string[], options: { now?: Date; lifetimeMs?: number } = {}): IssuedLeaf {
    if (dnsNames.length === 0 || dnsNames.length > 8) throw new Error("a server certificate needs between one and eight names");
    for (const dns of dnsNames) {
      if (!isPlainDnsName(dns)) throw new Error(`${dns} is not a plain DNS name`);
      if (dns !== this.permittedDomain && !dns.endsWith(`.${this.permittedDomain}`)) throw new Error(`${dns} is outside the permitted domain ${this.permittedDomain}`);
    }
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const spki = spkiOf(publicKey);
    const now = options.now ?? new Date();
    const notBefore = new Date(now.getTime() - 5 * 60_000);
    const requested = new Date(now.getTime() + (options.lifetimeMs ?? 12 * 3_600_000));
    const notAfter = requested.getTime() > this.notAfter.getTime() ? this.notAfter : requested;
    const der = certificate({
      subject: dnsNames[0] as string,
      spki,
      issuer: this.#issuer,
      notBefore,
      notAfter,
      extensions: [
        extension(OID.basicConstraints, true, seq()),
        extension(OID.keyUsage, true, bitString(Buffer.from([0x80]), 7)),
        extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
        extension(OID.subjectAltName, false, seq(...dnsNames.map((dns) => ia5(0x82, dns)))),
        extension(OID.subjectKeyId, false, octets(keyId(spki))),
        extension(OID.authorityKeyId, false, seq(tlv(0x80, this.#issuer.keyId)))
      ]
    });
    return { certificatePem: pem("CERTIFICATE", der), privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string, dnsNames: [...dnsNames], notAfter };
  }
}

/** Throws unless `leafPem` is signed by `caPem`, covers every name, and is currently valid. */
export function verifyIssued(caPem: string, leafPem: string, dnsNames: readonly string[], at: Date = new Date()): void {
  const ca = new X509Certificate(caPem);
  const leaf = new X509Certificate(leafPem);
  if (!leaf.checkIssued(ca) || !leaf.verify(ca.publicKey)) throw new Error("the leaf is not signed by the CA");
  if (at < new Date(leaf.validFrom) || at > new Date(leaf.validTo)) throw new Error("the leaf is not currently valid");
  for (const dns of dnsNames) if (leaf.checkHost(dns) === undefined) throw new Error(`the leaf does not cover ${dns}`);
}

export const privateKeyFromPem = (pemText: string): KeyObject => createPrivateKey(pemText);
