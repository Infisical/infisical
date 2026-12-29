import { createPublicKey, webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { RuleViolationError } from "@app/domains/lib/errors";
import { getPqcCrypto, initializePqcSupport } from "@app/lib/crypto/pqc";
import { verifyPqcOpenSSLAvailability } from "@app/lib/crypto/pqc/pqc-openssl";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipServerCertificateTtl } from "../../models/kmip-server-certificate-ttl";
import { buildKmipIssuingCa } from "../../testing/kmip-issuing-ca-fixture";
import { issueKmipClientCertificate, issueKmipServerCertificate } from "./kmip-certificate";

const EC_ALGORITHM = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };

const DAY_MS = 24 * 60 * 60 * 1000;

const setup = async () => {
  const [server, client] = await Promise.all([buildKmipIssuingCa("Server"), buildKmipIssuingCa("Client")]);
  return { server, client, cas: { serverCa: server.ca, clientCa: client.ca } };
};

const generateEcKeys = () =>
  webcrypto.subtle.generateKey(EC_ALGORITHM, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

const buildCsr = async (keys: CryptoKeyPair, signingAlgorithm: Algorithm, name = "CN=kmip-client") =>
  (await x509.Pkcs10CertificateRequestGenerator.create({ name, keys, signingAlgorithm })).toString("pem");

const pemChain = (...certificates: x509.X509Certificate[]) =>
  certificates
    .map((certificate) => certificate.toString("pem"))
    .join("\n")
    .trim();

const client = { clientId: "client-id", projectId: "project-id", ttl: "1d" };

const extensionsOf = (certificate: x509.X509Certificate) =>
  certificate.extensions.map(({ type, critical }) => [type, critical]);

const LEAF_EXTENSIONS = [
  ["2.5.29.19", false],
  ["2.5.29.35", false],
  ["2.5.29.14", false],
  ["2.5.29.32", false],
  ["2.5.29.15", true],
  ["2.5.29.37", true]
];

describe("issueKmipClientCertificate", () => {
  test("should issue a certificate and key pair signed by the client CA", async () => {
    // Setup
    const { cas, client: clientCa } = await setup();

    // Action
    const issued = await issueKmipClientCertificate({ ...cas, ...client, keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 });

    // Assert
    const { certificate } = issued;
    expect(await certificate.verify({ publicKey: clientCa.certificate.publicKey })).toBe(true);
    expect(certificate.issuer).toBe(clientCa.certificate.subject);
    expect(certificate.subjectName.getField("CN")).toEqual(["client-id"]);
    expect(certificate.subjectName.getField("OU")).toEqual(["project-id"]);
    expect(certificate.serialNumber).toBe(issued.serialNumber);
    expect(issued.keyAlgorithm).toBe(CertKeyAlgorithm.ECDSA_P256);
    expect(issued.expiration.getTime() - issued.issuedAt.getTime()).toBe(DAY_MS);
    expect(createPublicKey(issued.privateKey as string).export({ format: "der", type: "spki" })).toEqual(
      Buffer.from(certificate.publicKey.rawData)
    );
  });

  test("should carry the client leaf extensions in order", async () => {
    // Setup
    const { cas } = await setup();

    // Action
    const { certificate } = await issueKmipClientCertificate({
      ...cas,
      ...client,
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256
    });

    // Assert
    expect(extensionsOf(certificate)).toEqual(LEAF_EXTENSIONS);
    expect(certificate.getExtension(x509.BasicConstraintsExtension)?.ca).toBe(false);
    expect(certificate.getExtension(x509.CertificatePolicyExtension)?.policies).toEqual(["2.5.29.32.0"]);
    expect(certificate.getExtension(x509.KeyUsagesExtension)?.usages).toBe(
      // eslint-disable-next-line no-bitwise
      x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment | x509.KeyUsageFlags.keyAgreement
    );
    expect(certificate.getExtension(x509.ExtendedKeyUsageExtension)?.usages).toEqual([
      x509.ExtendedKeyUsage.clientAuth
    ]);
  });

  test("should return the server CA's chain, which the client verifies its server with", async () => {
    // Setup
    const { cas, server } = await setup();

    // Action
    const issued = await issueKmipClientCertificate({ ...cas, ...client, keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 });

    // Assert
    expect(issued.certificateChain).toBe(pemChain(server.certificate, server.root));
  });

  test("should sign a CSR's key and keep only its organization, locality, province and country", async () => {
    // Setup
    const { cas, client: clientCa } = await setup();
    const keys = await generateEcKeys();
    const csr = await buildCsr(keys, EC_ALGORITHM, "CN=ignored, OU=ignored, O=Acme, L=Paris, ST=IDF, C=FR");

    // Action
    const issued = await issueKmipClientCertificate({ ...cas, ...client, csr });

    // Assert
    const { certificate, privateKey } = issued;
    const field = (name: string) => certificate.subjectName.getField(name);
    expect(["CN", "OU", "O", "L", "ST", "C"].map(field)).toEqual([
      ["client-id"],
      ["project-id"],
      ["Acme"],
      ["Paris"],
      ["IDF"],
      ["FR"]
    ]);
    expect(Buffer.from(certificate.publicKey.rawData)).toEqual(
      Buffer.from(await webcrypto.subtle.exportKey("spki", keys.publicKey))
    );
    expect(await certificate.verify({ publicKey: clientCa.certificate.publicKey })).toBe(true);
    expect(privateKey).toBeUndefined();
    expect(issued.keyAlgorithm).toBe(CertKeyAlgorithm.ECDSA_P256);
  });

  test("should sign a CSR certificate with the CA's algorithm, whatever the CSR's key", async () => {
    // Setup
    const { cas } = await setup();
    const p384 = { name: "ECDSA", namedCurve: "P-384", hash: "SHA-384" };
    const keys = (await webcrypto.subtle.generateKey(p384, true, ["sign", "verify"])) as CryptoKeyPair;

    // Action
    const issued = await issueKmipClientCertificate({ ...cas, ...client, csr: await buildCsr(keys, p384) });

    // Assert
    expect(issued.keyAlgorithm).toBe(CertKeyAlgorithm.ECDSA_P384);
    expect(issued.certificate.signatureAlgorithm).toMatchObject({ name: "ECDSA", hash: { name: "SHA-256" } });
  });

  test("should sign a generated key's certificate with the key's algorithm, not the CA's", async () => {
    // Setup
    const { cas } = await setup();

    // Action
    const issued = await issueKmipClientCertificate({ ...cas, ...client, keyAlgorithm: CertKeyAlgorithm.ECDSA_P384 });

    // Assert
    expect(issued.certificate.signatureAlgorithm).toMatchObject({ hash: { name: "SHA-384" } });
  });

  test("should refuse to issue without a CSR or a key algorithm", async () => {
    // Setup
    const { cas } = await setup();

    // Action
    const result = issueKmipClientCertificate({ ...cas, ...client });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "keyAlgorithm is required when not providing a CSR" })
    );
  });

  test("should refuse a CSR whose signature doesn't match its key", async () => {
    // Setup
    const { cas } = await setup();
    const der = Buffer.from(
      new x509.Pkcs10CertificateRequest(await buildCsr(await generateEcKeys(), EC_ALGORITHM)).rawData
    );
    const nameOffset = der.indexOf("kmip-client");
    der.write("kmip-clienT", nameOffset);
    const tampered = new x509.Pkcs10CertificateRequest(new Uint8Array(der)).toString("pem");

    // Action
    const result = issueKmipClientCertificate({ ...cas, ...client, csr: tampered });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Invalid CSR signature" }));
  });

  test("should refuse a TTL that outlives the CA before looking at the CSR", async () => {
    // Setup
    const { cas } = await setup();

    // Action
    const result = issueKmipClientCertificate({ ...cas, ...client, ttl: "2y", csr: "not a csr" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "notAfter date is after CA certificate's notAfter date" })
    );
  });

  describe("with post-quantum keys", () => {
    let isPqcOpensslAvailable = false;

    beforeAll(async () => {
      await initializePqcSupport();
      isPqcOpensslAvailable = await verifyPqcOpenSSLAvailability();
    });

    afterAll(() => {
      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
    });

    const buildPqcCsr = async (name: CertKeyAlgorithm) => {
      const keys = (await getPqcCrypto().subtle.generateKey({ name }, true, ["sign", "verify"])) as CryptoKeyPair;
      return buildCsr(keys, { name });
    };

    test("should refuse a composite CSR", async ({ skip }) => {
      if (!isPqcOpensslAvailable) skip();
      // Setup
      const { cas } = await setup();
      const csr = await buildPqcCsr(CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512);

      // Action
      const result = issueKmipClientCertificate({ ...cas, ...client, csr });

      // Assert
      await expect(result).rejects.toThrow(
        new RuleViolationError({
          message:
            "KMIP client certificates can't use composite MLDSA65-ECDSA-P256-SHA512 keys. Generate the CSR with an RSA, ECDSA or ML-DSA key."
        })
      );
    });

    test("should issue a certificate for an ML-DSA-65 CSR", async ({ skip }) => {
      if (!isPqcOpensslAvailable) skip();
      // Setup
      const { cas } = await setup();
      const csr = await buildPqcCsr(CertKeyAlgorithm.ML_DSA_65);

      // Action
      const issued = await issueKmipClientCertificate({ ...cas, ...client, csr });

      // Assert
      expect(issued.keyAlgorithm).toBe(CertKeyAlgorithm.ML_DSA_65);
      expect(issued.certificate.toString("pem")).toContain("BEGIN CERTIFICATE");
    });
  });
});

describe("issueKmipServerCertificate", () => {
  const server = { hostnamesOrIps: "kmip.example.com, 10.0.0.1", ttl: KmipServerCertificateTtl.create("30d") };

  test("should issue a certificate signed by the server CA for the given names", async () => {
    // Setup
    const { cas, server: serverCa } = await setup();

    // Action
    const issued = await issueKmipServerCertificate({
      ...cas,
      ...server,
      commonName: "primary",
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256
    });

    // Assert
    const { certificate } = issued;
    expect(await certificate.verify({ publicKey: serverCa.certificate.publicKey })).toBe(true);
    expect(certificate.subject).toBe("CN=primary");
    expect(certificate.issuer).toBe(serverCa.certificate.subject);
    expect(certificate.serialNumber).toBe(issued.serialNumber);
    expect(issued.expiration.getTime() - issued.issuedAt.getTime()).toBe(30 * DAY_MS);
    expect(createPublicKey(issued.privateKey).export({ format: "der", type: "spki" })).toEqual(
      Buffer.from(certificate.publicKey.rawData)
    );
  });

  test("should carry the server leaf extensions in order, the SANs last", async () => {
    // Setup
    const { cas } = await setup();

    // Action
    const { certificate } = await issueKmipServerCertificate({ ...cas, ...server });

    // Assert
    expect(extensionsOf(certificate)).toEqual([...LEAF_EXTENSIONS, ["2.5.29.17", false]]);
    expect(certificate.getExtension(x509.KeyUsagesExtension)?.usages).toBe(
      // eslint-disable-next-line no-bitwise
      x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment
    );
    expect(certificate.getExtension(x509.ExtendedKeyUsageExtension)?.usages).toEqual([
      x509.ExtendedKeyUsage.serverAuth
    ]);
    expect(certificate.getExtension(x509.SubjectAlternativeNameExtension)?.names.toJSON()).toEqual([
      { type: "dns", value: "kmip.example.com" },
      { type: "ip", value: "10.0.0.1" }
    ]);
  });

  test("should return its own chain and the client CA's, which the server verifies its clients with", async () => {
    // Setup
    const { cas, server: serverCa, client: clientCa } = await setup();

    // Action
    const issued = await issueKmipServerCertificate({ ...cas, ...server });

    // Assert
    expect(issued.certificateChain).toBe(pemChain(serverCa.certificate, serverCa.root));
    expect(issued.clientCertificateChain).toBe(pemChain(clientCa.certificate, clientCa.root));
  });

  test("should default the common name and use the CA's algorithm", async () => {
    // Setup
    const { cas } = await setup();

    // Action
    const issued = await issueKmipServerCertificate({ ...cas, ...server });

    // Assert
    expect(issued.commonName).toBe("kmip-server");
    expect(issued.certificate.subject).toBe("CN=kmip-server");
    expect(issued.keyAlgorithm).toBe(CertKeyAlgorithm.ECDSA_P256);
  });

  test.each(["x,O=Other", "a,b", "#1", "a+OU=b"])("should keep %s as one common name", async (commonName) => {
    // Setup
    const { cas } = await setup();

    // Action
    const issued = await issueKmipServerCertificate({ ...cas, ...server, commonName });

    // Assert
    expect(issued.commonName).toBe(commonName);
    expect(issued.certificate.subjectName.toJSON()).toEqual([{ CN: [commonName] }]);
  });

  test("should sign with the key's algorithm, not the CA's", async () => {
    // Setup
    const { cas } = await setup();

    // Action
    const issued = await issueKmipServerCertificate({ ...cas, ...server, keyAlgorithm: CertKeyAlgorithm.ECDSA_P384 });

    // Assert
    expect(issued.certificate.signatureAlgorithm).toMatchObject({ hash: { name: "SHA-384" } });
  });

  test("should refuse names that are neither hostnames nor IPs", async () => {
    // Setup
    const { cas } = await setup();

    // Action
    const result = issueKmipServerCertificate({ ...cas, ...server, hostnamesOrIps: "localhost, admin@example.com" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          'Cannot issue a KMIP server certificate for "admin@example.com". Each hostname or IP must be a hostname (such as kmip.example.com or localhost) or an IP address.'
      })
    );
  });
});
