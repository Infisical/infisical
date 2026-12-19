import { CertificateFingerprint } from "./certificate-fingerprint";

describe("CertificateFingerprint.fromHexDigest", () => {
  test("should upper-case the digest and join its bytes with colons", () => {
    expect(CertificateFingerprint.fromHexDigest("1a2f73").toJSON()).toBe("1A:2F:73");
  });
});
