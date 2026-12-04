import { describe, expect, test } from "vitest";

import { formatFingerprint } from "@app/services/certificate/certificate-fns";

import { buildCertificateFilter, parseCertificateFilterValue } from "./audit-log-certificate-filter";

const SHA1_HEX = "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3";
const SHA256_HEX = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

describe("parseCertificateFilterValue", () => {
  test("a certificate ID is matched by ID only", () => {
    expect(parseCertificateFilterValue(" 3F2504E0-4F89-41D3-9A0C-0305E82C3301 ")).toEqual({
      certificateId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
      serialNumbers: []
    });
  });

  test("an openssl-style serial matches every stored spelling of it", () => {
    const parsed = parseCertificateFilterValue("00:8A:1B:2C");

    expect(parsed?.serialNumbers).toEqual(expect.arrayContaining(["008a1b2c", "8a1b2c", "8a1b2c".padStart(40, "0")]));
    expect(parsed?.fingerprintSha1).toBeUndefined();
    expect(parsed?.fingerprintSha256).toBeUndefined();
  });

  test("serial spellings are matched in both cases", () => {
    const parsed = parseCertificateFilterValue("8a:1b:2c");

    expect(parsed?.serialNumbers).toEqual(
      expect.arrayContaining(["8a1b2c", "8A1B2C", "8a1b2c".padStart(40, "0"), "8A1B2C".padStart(40, "0")])
    );
  });

  test("a 40-character value is looked up as a serial and as a SHA-1 thumbprint", () => {
    const parsed = parseCertificateFilterValue(SHA1_HEX.toUpperCase());

    expect(parsed?.serialNumbers).toContain(SHA1_HEX);
    expect(parsed?.fingerprintSha1).toBe("A9:4A:8F:E5:CC:B1:9B:A6:1C:4C:08:73:D3:91:E9:87:98:2F:BB:D3");
    expect(parsed?.fingerprintSha256).toBeUndefined();
  });

  test("a colon-separated SHA-256 thumbprint is normalized to the stored format", () => {
    const withColons = formatFingerprint(SHA256_HEX);

    expect(parseCertificateFilterValue(withColons.toLowerCase())?.fingerprintSha256).toBe(withColons);
  });

  test("space- and dash-separated values are accepted", () => {
    expect(parseCertificateFilterValue("8a 1b-2c")?.serialNumbers).toContain("8a1b2c");
  });

  test.each([["hello"], [":: --"], ["SHA1 Fingerprint=AB:CD"], ["a".repeat(65)]])("'%s' is rejected", (value) => {
    expect(parseCertificateFilterValue(value)).toBeNull();
  });
});

describe("buildCertificateFilter", () => {
  test("merges the matched certificates' IDs and serial spellings with the input, without duplicates", () => {
    const parsed = parseCertificateFilterValue("8a1b2c");
    if (!parsed) throw new Error("expected the serial to parse");

    const filter = buildCertificateFilter(parsed, [
      { id: "cert-1", serialNumber: "8a1b2c".padStart(40, "0") },
      { id: "cert-2", serialNumber: "8a1b2c" }
    ]);

    expect(filter.certificateIds).toEqual(["cert-1", "cert-2"]);
    expect(filter.serialNumbers).toContain("8a1b2c");
    expect(filter.serialNumbers).toContain("8a1b2c".padStart(40, "0"));
    expect(new Set(filter.serialNumbers).size).toBe(filter.serialNumbers.length);
  });

  test("a matched certificate stored with an uppercase serial is matched in both cases", () => {
    const parsed = parseCertificateFilterValue("3f2504e0-4f89-41d3-9a0c-0305e82c3301");
    if (!parsed) throw new Error("expected the ID to parse");

    const filter = buildCertificateFilter(parsed, [
      { id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301", serialNumber: "35DC448B14D86FC1DE6603CC4F8A06D1E90C4EA0" }
    ]);

    expect(filter.serialNumbers).toEqual(
      expect.arrayContaining(["35DC448B14D86FC1DE6603CC4F8A06D1E90C4EA0", "35dc448b14d86fc1de6603cc4f8a06d1e90c4ea0"])
    );
  });

  test("a certificate ID input keeps the ID even when no row matches", () => {
    const parsed = parseCertificateFilterValue("3f2504e0-4f89-41d3-9a0c-0305e82c3301");
    if (!parsed) throw new Error("expected the ID to parse");

    expect(buildCertificateFilter(parsed, [])).toEqual({
      certificateIds: ["3f2504e0-4f89-41d3-9a0c-0305e82c3301"],
      serialNumbers: []
    });
  });
});
