import { KmipClientCertificate } from "./kmip-client-certificate";

const expiration = new Date("2026-06-01T00:00:00Z");

const certificate = KmipClientCertificate.create({
  kmipClientId: "client-id",
  serialNumber: "01",
  keyAlgorithm: "RSA_2048",
  issuedAt: new Date("2026-01-01T00:00:00Z"),
  expiration
});

describe("KmipClientCertificate.belongsTo", () => {
  test("should be true only for the client it was issued to", () => {
    expect(certificate.belongsTo("client-id")).toBe(true);
    expect(certificate.belongsTo("other-client-id")).toBe(false);
  });
});

describe("KmipClientCertificate.isExpired", () => {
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
