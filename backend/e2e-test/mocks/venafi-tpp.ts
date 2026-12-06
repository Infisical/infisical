import { randomUUID, webcrypto } from "node:crypto";
import https from "node:https";
import { AddressInfo } from "node:net";

import * as x509 from "@peculiar/x509";

export const POLICY_DN = "\\VED\\Policy\\E2E";
const ECDSA = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };

export enum Ready {
  AfterOnePending = "after-one-pending",
  Never = "never",
  OtherKey = "other-key"
}

type TStoredCertificate = { dn: string; pem: string; retrievals: number; ready: Ready };

export const startFakeTpp = async () => {
  x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  const rootKeys = await webcrypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
  const rootCert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "01",
    name: "CN=Fake Venafi Root",
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 86_400_000),
    signingAlgorithm: ECDSA,
    keys: rootKeys as unknown as CryptoKeyPair,
    extensions: [new x509.BasicConstraintsExtension(true, undefined, true)]
  });

  const tlsKeys = await webcrypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
  const tlsCert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "02",
    name: "CN=localhost",
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 86_400_000),
    signingAlgorithm: ECDSA,
    keys: tlsKeys as unknown as CryptoKeyPair,
    extensions: [new x509.SubjectAlternativeNameExtension([{ type: "dns", value: "localhost" }])]
  });
  const tlsKeyPem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(
    await webcrypto.subtle.exportKey("pkcs8", tlsKeys.privateKey)
  ).toString("base64")}\n-----END PRIVATE KEY-----\n`;

  const state = {
    certificates: new Map<string, TStoredCertificate>(),
    submittedBodies: [] as Record<string, unknown>[],
    retrieveCalls: 0,
    nextReady: Ready.AfterOnePending,
    authUnavailable: false,
    omitCertificateDN: false
  };

  const handleRequest = async (body: Record<string, unknown>) => {
    state.submittedBodies.push(body);
    const csr = new x509.Pkcs10CertificateRequest(String(body.PKCS10));
    const otherKeys = await webcrypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
    const ready = state.nextReady;
    const publicKey = ready === Ready.OtherKey ? otherKeys.publicKey : await csr.publicKey.export();
    const leaf = await x509.X509CertificateGenerator.create({
      serialNumber: randomUUID().replace(/-/g, "").slice(0, 16),
      subject: csr.subject,
      issuer: rootCert.subject,
      notBefore: new Date(Date.now() - 60_000),
      notAfter: new Date(Date.now() + 86_400_000),
      signingAlgorithm: ECDSA,
      signingKey: rootKeys.privateKey as unknown as CryptoKey,
      publicKey: publicKey as unknown as x509.PublicKeyType
    });
    const dn = `${String(body.PolicyDN).replace(/\\$/, "")}\\${String(body.ObjectName)}`;
    state.certificates.set(dn, { dn, pem: leaf.toString("pem"), retrievals: 0, ready });
    return state.omitCertificateDN ? { Guid: `{${randomUUID()}}` } : { CertificateDN: dn, Guid: `{${randomUUID()}}` };
  };

  const server = https.createServer({ key: tlsKeyPem, cert: tlsCert.toString("pem") }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const path = req.url ?? "";

      if (path.endsWith("/vedauth/authorize/oauth")) {
        if (state.authUnavailable) {
          send(503, { Error: "Service Unavailable" });
          return;
        }
        send(200, {
          access_token: randomUUID(),
          refresh_token: randomUUID(),
          expires: Math.floor(Date.now() / 1000) + 3600,
          expires_in: 3600,
          token_type: "Bearer",
          scope: String(body.scope ?? ""),
          identity: "local:{e2e}"
        });
        return;
      }
      if (path.includes("/vedauth/revoke/token")) {
        res.writeHead(200);
        res.end();
        return;
      }
      if (path.endsWith("/vedsdk/certificates/request")) {
        handleRequest(body).then((answer) => send(200, answer), (err) => send(500, { Error: String(err) }));
        return;
      }
      if (path.endsWith("/vedsdk/certificates/retrieve")) {
        state.retrieveCalls += 1;
        const stored = state.certificates.get(String(body.CertificateDN));
        if (!stored) {
          send(400, { Error: `Certificate does not exist: ${String(body.CertificateDN)}` });
          return;
        }
        stored.retrievals += 1;
        const waiting =
          stored.ready === Ready.Never || (stored.ready === Ready.AfterOnePending && stored.retrievals === 1);
        if (waiting) {
          send(202, { Stage: "500", Status: "Post CSR" });
          return;
        }
        const data = `${stored.pem}\n${rootCert.toString("pem")}`;
        send(200, { CertificateData: Buffer.from(data).toString("base64"), Format: "Base64" });
        return;
      }
      send(404, { Error: `unhandled ${path}` });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `https://localhost:${port}/e2e`,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      })
  };
};
