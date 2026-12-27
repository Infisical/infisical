import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { buildKmipIssuingCa } from "../testing/kmip-issuing-ca-fixture";
import { OrgKmipCa } from "./org-kmip-ca";

const XOR_BYTE = 0x5a;
const flip = (value: Buffer) => Buffer.from(value.map((byte) => (byte + XOR_BYTE) % 256));
const unflip = (value: Buffer) => Buffer.from(value.map((byte) => (byte + 256 - XOR_BYTE) % 256));

const generated = async (name: string, serialNumber: string) => {
  const { certificate } = await buildKmipIssuingCa(name);
  return {
    serialNumber,
    issuedAt: certificate.notBefore,
    expiration: certificate.notAfter,
    certificate,
    privateKey: Buffer.from(`${name} key`)
  };
};

describe("OrgKmipCa.create", () => {
  test("should encrypt certificates and keys as DER and each chain as the root's PEM", async () => {
    // Setup
    const [root, server, client] = await Promise.all([
      generated("Root", "01"),
      generated("Server", "02"),
      generated("Client", "03")
    ]);

    // Action
    const row = OrgKmipCa.create(
      { orgId: "org-id", keyAlgorithm: CertKeyAlgorithm.RSA_2048, root, server, client },
      flip
    ).toJSON();

    // Assert
    const rootPem = Buffer.from(root.certificate.toString("pem"));
    expect(row).toMatchObject({
      orgId: "org-id",
      caKeyAlgorithm: "RSA_2048",
      rootCaSerialNumber: "01",
      rootCaIssuedAt: root.issuedAt,
      rootCaExpiration: root.expiration,
      serverIntermediateCaSerialNumber: "02",
      serverIntermediateCaIssuedAt: server.issuedAt,
      serverIntermediateCaExpiration: server.expiration,
      clientIntermediateCaSerialNumber: "03",
      clientIntermediateCaIssuedAt: client.issuedAt,
      clientIntermediateCaExpiration: client.expiration
    });
    expect(unflip(row.encryptedRootCaCertificate)).toEqual(Buffer.from(root.certificate.rawData));
    expect(unflip(row.encryptedRootCaPrivateKey)).toEqual(root.privateKey);
    expect(unflip(row.encryptedServerIntermediateCaCertificate)).toEqual(Buffer.from(server.certificate.rawData));
    expect(unflip(row.encryptedServerIntermediateCaChain)).toEqual(rootPem);
    expect(unflip(row.encryptedServerIntermediateCaPrivateKey)).toEqual(server.privateKey);
    expect(unflip(row.encryptedClientIntermediateCaCertificate)).toEqual(Buffer.from(client.certificate.rawData));
    expect(unflip(row.encryptedClientIntermediateCaChain)).toEqual(rootPem);
    expect(unflip(row.encryptedClientIntermediateCaPrivateKey)).toEqual(client.privateKey);
  });
});

describe("OrgKmipCa issuing CAs", () => {
  test("should hand out the server and the client CA under the shared root", async () => {
    // Setup
    const [root, server, client] = await Promise.all([
      generated("Root", "01"),
      generated("Server", "02"),
      generated("Client", "03")
    ]);
    const ca = OrgKmipCa.create(
      { orgId: "org-id", keyAlgorithm: CertKeyAlgorithm.ECDSA_P256, root, server, client },
      flip
    );

    // Action
    const [serverCa, clientCa] = [ca.serverCa(unflip), ca.clientCa(unflip)];

    // Assert
    expect(serverCa.certificate.subject).toBe("CN=Server");
    expect(clientCa.certificate.subject).toBe("CN=Client");
    expect([serverCa.keyAlgorithm, clientCa.keyAlgorithm]).toEqual(["EC_prime256v1", "EC_prime256v1"]);
    expect(serverCa.trustChain()).toBe(
      `${server.certificate.toString("pem")}\n${root.certificate.toString("pem")}`.trim()
    );
    expect(clientCa.trustChain()).toBe(
      `${client.certificate.toString("pem")}\n${root.certificate.toString("pem")}`.trim()
    );
  });
});
