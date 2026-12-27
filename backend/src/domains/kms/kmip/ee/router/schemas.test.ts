import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { kmipCertificateTtlField, kmipKeyAlgorithmField, kmipServerHostnamesOrIpsField } from "./schemas";

const firstIssue = (result: { error?: { issues: { message: string }[] } }) => result.error?.issues[0]?.message;

describe("kmipServerHostnamesOrIpsField", () => {
  test("should normalize the list to a comma and a space", () => {
    expect(kmipServerHostnamesOrIpsField.parse(" localhost ,10.0.0.1,kmip.example.com ")).toBe(
      "localhost, 10.0.0.1, kmip.example.com"
    );
  });

  test.each([undefined, "", "  "])("should accept %j as an empty list", (value) => {
    expect(kmipServerHostnamesOrIpsField.parse(value)).toBe("");
  });

  test("should reject a list longer than the column", () => {
    // Setup
    const list = Array.from({ length: 300 }, (_, index) => `kmip-${index}.example.com`).join(",");

    // Action
    const result = kmipServerHostnamesOrIpsField.safeParse(list);

    // Assert
    expect(firstIssue(result)).toBe("Hostnames or IPs must be at most 4096 characters");
  });

  test("should reject a list with an entry that is neither a hostname nor an IP", () => {
    // Action
    const result = kmipServerHostnamesOrIpsField.safeParse("localhost, admin@example.com");

    // Assert
    expect(firstIssue(result)).toBe(
      "Each hostname or IP must be a hostname (such as kmip.example.com or localhost) or an IP address"
    );
  });
});

describe("kmipKeyAlgorithmField", () => {
  test.each([CertKeyAlgorithm.RSA_2048, CertKeyAlgorithm.ECDSA_P384, CertKeyAlgorithm.ML_DSA_65])(
    "should accept %s",
    (keyAlgorithm) => {
      expect(kmipKeyAlgorithmField.parse(keyAlgorithm)).toBe(keyAlgorithm);
    }
  );

  test("should say why a composite algorithm is refused", () => {
    // Action
    const result = kmipKeyAlgorithmField.safeParse(CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512);

    // Assert
    expect(firstIssue(result)).toBe(
      "KMIP certificates can't use composite ML-DSA keys. Choose an RSA, ECDSA or ML-DSA key algorithm."
    );
  });

  test("should keep zod's message for an unknown algorithm", () => {
    expect(firstIssue(kmipKeyAlgorithmField.safeParse("RSA_2047"))).toMatch(/^Invalid enum value/);
  });

  test("should list only the algorithms it accepts", () => {
    expect(kmipKeyAlgorithmField.options).toContain(CertKeyAlgorithm.ML_DSA_65);
    expect(kmipKeyAlgorithmField.options).not.toContain(CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512);
  });
});

describe("kmipCertificateTtlField", () => {
  test("should accept a duration of an hour", () => {
    expect(kmipCertificateTtlField.parse("1h")).toBe("1h");
  });

  test.each(["1m", "soon", ""])("should reject %j", (ttl) => {
    expect(firstIssue(kmipCertificateTtlField.safeParse(ttl))).toBe(
      "TTL must be a valid duration of at least 1 hour (e.g. 12h, 30d, 1y)"
    );
  });
});
