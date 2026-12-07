import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { getKmipServerAltNameType, kmipKeyAlgorithmField, kmipServerHostnamesOrIpsField } from "./kmip-fns";

describe("getKmipServerAltNameType", () => {
  test.each([
    ["kmip.example.com", "dns"],
    ["localhost", "dns"],
    ["*.kmip.example.com", "dns"],
    ["10.0.0.1", "ip"],
    ["::1", "ip"],
    ["admin@example.com", null],
    ["https://kmip.example.com", null],
    ["", null]
  ])("%s is %s", (altName, expected) => {
    expect(getKmipServerAltNameType(altName)).toBe(expected);
  });
});

describe("kmipServerHostnamesOrIpsField", () => {
  test("normalises the separators and accepts names a certificate can carry", () => {
    expect(kmipServerHostnamesOrIpsField.parse(" localhost ,10.0.0.1,kmip.example.com ")).toBe(
      "localhost, 10.0.0.1, kmip.example.com"
    );
  });

  test("rejects a list longer than the 4096-character columns it is stored in", () => {
    const longList = Array.from({ length: 300 }, (_, i) => `kmip-${i}.example.com`).join(",");
    expect(kmipServerHostnamesOrIpsField.safeParse(longList).success).toBe(false);
  });

  test("rejects an entry a certificate cannot carry", () => {
    expect(kmipServerHostnamesOrIpsField.safeParse("kmip.example.com, admin@example.com").success).toBe(false);
  });
});

describe("kmipKeyAlgorithmField", () => {
  it("accepts the RSA and ECDSA keys Infisical can generate for KMIP", () => {
    [CertKeyAlgorithm.RSA_2048, CertKeyAlgorithm.ECDSA_P384].forEach((keyAlgorithm) =>
      expect(kmipKeyAlgorithmField.safeParse(keyAlgorithm).success).toBe(true)
    );
  });

  it("refuses ML-DSA and composite keys and points to a CSR", () => {
    [CertKeyAlgorithm.ML_DSA_65, CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512].forEach((keyAlgorithm) => {
      const result = kmipKeyAlgorithmField.safeParse(keyAlgorithm);
      expect(result.success).toBe(false);
      expect(result.error?.issues[0].message).toMatch(/send a certificate signing request instead/);
    });
  });
});
