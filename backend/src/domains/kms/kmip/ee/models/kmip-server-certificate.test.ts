import { buildKmipIssuingCa } from "../testing/kmip-issuing-ca-fixture";
import { KmipServerCertificate } from "./kmip-server-certificate";

describe("KmipServerCertificate.create", () => {
  test("should encrypt the certificate as DER and the chain as PEM", async () => {
    // Setup
    const { certificate, root } = await buildKmipIssuingCa("Server");
    const encrypt = (plainText: Buffer) => Buffer.concat([Buffer.from("encrypted:"), plainText]);

    // Action
    const row = KmipServerCertificate.create(
      {
        orgId: "org-id",
        commonName: "primary",
        altNames: "localhost",
        serialNumber: "01",
        keyAlgorithm: "RSA_2048",
        issuedAt: certificate.notBefore,
        expiration: certificate.notAfter,
        certificate,
        certificateChain: root.toString("pem")
      },
      encrypt
    ).toJSON();

    // Assert
    expect(row).toEqual({
      id: expect.any(String) as string,
      orgId: "org-id",
      commonName: "primary",
      altNames: "localhost",
      serialNumber: "01",
      keyAlgorithm: "RSA_2048",
      issuedAt: certificate.notBefore,
      expiration: certificate.notAfter,
      encryptedCertificate: encrypt(Buffer.from(certificate.rawData)),
      encryptedChain: encrypt(Buffer.from(root.toString("pem")))
    });
  });
});

describe("KmipServerCertificate.isExpired", () => {
  const expiration = new Date("2026-06-01T00:00:00Z");
  const certificate = KmipServerCertificate.restore({
    id: "certificate-id",
    orgId: "org-id",
    commonName: "primary",
    altNames: "localhost",
    serialNumber: "01",
    keyAlgorithm: "RSA_2048",
    issuedAt: new Date("2026-01-01T00:00:00Z"),
    expiration,
    encryptedCertificate: Buffer.from("certificate"),
    encryptedChain: Buffer.from("chain")
  });

  test.each([
    ["before its expiration", -1, false],
    ["at its expiration", 0, false],
    ["after its expiration", 1, true]
  ])("should answer %s", (_, offsetMs, expected) => {
    // Action
    const isExpired = certificate.isExpired(new Date(expiration.getTime() + offsetMs));

    // Assert
    expect(isExpired).toBe(expected);
  });
});
