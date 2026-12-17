import { OrgGatewayCa } from "./org-gateway-ca";

const now = new Date("2026-06-01T12:00:00Z");

const material = () => ({
  encryptedRootGatewayCaPrivateKey: Buffer.from("root-key"),
  encryptedRootGatewayCaCertificate: Buffer.from("root-cert"),
  encryptedGatewayServerCaPrivateKey: Buffer.from("server-key"),
  encryptedGatewayServerCaCertificate: Buffer.from("server-cert"),
  encryptedGatewayServerCaCertificateChain: Buffer.from("server-chain"),
  encryptedGatewayClientCaPrivateKey: Buffer.from("client-key"),
  encryptedGatewayClientCaCertificate: Buffer.from("client-cert"),
  encryptedGatewayClientCaCertificateChain: Buffer.from("client-chain")
});

describe("OrgGatewayCa.create", () => {
  test("should carry the encrypted material unchanged under a fresh id", () => {
    // Setup
    const input = { orgId: "org-1", ...material() };

    // Action
    const ca = OrgGatewayCa.create(input, now);

    // Assert
    expect(ca.toJSON()).toEqual({ id: ca.id, ...input, createdAt: now, updatedAt: now });
    expect(ca.encryptedGatewayClientCaCertificateChain).toEqual(Buffer.from("client-chain"));
  });
});

describe("OrgGatewayCa.restore", () => {
  test("should rebuild the same record with toJSON", () => {
    // Setup
    const record = { id: "ca-1", orgId: "org-1", ...material(), createdAt: now, updatedAt: now };

    // Action
    const json = OrgGatewayCa.restore(record).toJSON();

    // Assert
    expect(json).toEqual(record);
  });
});
