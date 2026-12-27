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
