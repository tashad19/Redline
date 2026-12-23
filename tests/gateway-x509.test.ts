import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect, type TLSSocket } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { GatewayCa, isPlainDnsName, verifyIssued } from "../src/repair/gateway/x509.ts";

const dir = mkdtempSync(join(tmpdir(), "redline-x509-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const NAMES = ["api.redline.test", "copilot-api.redline.test", "redline.test"];

const handshake = (ca: string, serverName: string, leaf: { certificatePem: string; privateKeyPem: string }): Promise<string> =>
  new Promise((resolve) => {
    const server = createServer({ cert: leaf.certificatePem, key: leaf.privateKeyPem }, (socket) => socket.end("hi"));
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      const client: TLSSocket = connect({ host: "127.0.0.1", port, servername: serverName, ca }, () => {
        client.destroy();
        server.close();
        resolve("connected");
      });
      client.on("error", (error) => {
        server.close();
        resolve((error as { code?: string }).code ?? error.message);
      });
    });
  });

describe("gateway PKI (real X.509, real TLS handshakes)", () => {
  it("issues a CA and server certificate that Node's own X.509 parser and TLS stack accept", async () => {
    const ca = GatewayCa.create({ commonName: "Redline repair gateway CA", permittedDomain: "redline.test" });
    const leaf = ca.issueServerCertificate(NAMES);
    verifyIssued(ca.certificatePem, leaf.certificatePem, NAMES);
    const parsed = new X509Certificate(ca.certificatePem);
    assert.equal(parsed.ca, true);
    for (const name of NAMES) assert.equal(await handshake(ca.certificatePem, name, leaf), "connected", name);
  });

  it("refuses a name the certificate does not cover, a different CA, and an expired leaf", async () => {
    const ca = GatewayCa.create({ commonName: "ca one", permittedDomain: "redline.test" });
    const other = GatewayCa.create({ commonName: "ca two", permittedDomain: "redline.test" });
    const leaf = ca.issueServerCertificate(["api.redline.test"]);
    assert.notEqual(await handshake(ca.certificatePem, "copilot-api.redline.test", leaf), "connected");
    assert.notEqual(await handshake(other.certificatePem, "api.redline.test", leaf), "connected");
    const expired = ca.issueServerCertificate(["api.redline.test"], { now: new Date(Date.now() - 48 * 3_600_000), lifetimeMs: 3_600_000 });
    assert.notEqual(await handshake(ca.certificatePem, "api.redline.test", expired), "connected");
  });

  it("will not issue a certificate outside the permitted domain or for a malformed name", () => {
    const ca = GatewayCa.create({ commonName: "ca", permittedDomain: "redline.test" });
    for (const name of ["api.github.com", "api.githubcopilot.com", "redline.test.evil.com", "evil-redline.test", "*.redline.test", "localhost", "a b.redline.test"]) {
      assert.throws(() => ca.issueServerCertificate([name]), /./, name);
    }
    assert.throws(() => ca.issueServerCertificate([]));
    assert.throws(() => GatewayCa.create({ commonName: "x", permittedDomain: "*.test" }));
    assert.equal(isPlainDnsName("api.redline.test"), true);
    assert.equal(isPlainDnsName("localhost"), false);
  });

  it("never exposes the CA private key in anything it returns", () => {
    const ca = GatewayCa.create({ commonName: "ca", permittedDomain: "redline.test" });
    const leaf = ca.issueServerCertificate(["api.redline.test"]);
    const everything = JSON.stringify({ ca, leaf: { cert: leaf.certificatePem } });
    assert.ok(!/PRIVATE KEY/.test(everything));
    assert.ok(!/PRIVATE KEY/.test(ca.certificatePem));
  });

  it("carries a critical name constraint limiting the CA to its own domain (checked with OpenSSL when available)", () => {
    const ca = GatewayCa.create({ commonName: "ca", permittedDomain: "redline.test" });
    const exe = ["C:\\Program Files\\Git\\usr\\bin\\openssl.exe", "openssl"].find((candidate) => candidate === "openssl" || existsSync(candidate)) as string;
    const caFile = join(dir, "ca.pem");
    writeFileSync(caFile, ca.certificatePem);
    const text = spawnSync(exe, ["x509", "-in", caFile, "-noout", "-text"], { encoding: "utf8" });
    if (text.error || text.status !== 0) return; // OpenSSL is optional; the TLS tests above are the primary check.
    assert.match(text.stdout, /X509v3 Name Constraints: critical/);
    assert.match(text.stdout, /Permitted:\s+DNS:redline\.test/);
    const leaf = ca.issueServerCertificate(["api.redline.test"]);
    const leafFile = join(dir, "leaf.pem");
    writeFileSync(leafFile, leaf.certificatePem);
    const verify = spawnSync(exe, ["verify", "-CAfile", caFile, "-verify_hostname", "api.redline.test", leafFile], { encoding: "utf8" });
    assert.equal(verify.status, 0, `${verify.stdout}${verify.stderr}`);
  });
});
