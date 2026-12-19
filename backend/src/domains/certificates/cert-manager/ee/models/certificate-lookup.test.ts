import { CertificateLookup } from "./certificate-lookup";

const SHA1_HEX = "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3";
const SHA256_HEX = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const SHA256_FINGERPRINT =
  "2C:F2:4D:BA:5F:B0:A3:0E:26:E8:3B:2A:C5:B9:E2:9E:1B:16:1E:5C:1F:A7:42:5E:73:04:33:62:93:8B:98:24";

const parse = (value: string) => CertificateLookup.parse(value).toJSON();

describe("CertificateLookup.parse", () => {
  test("a certificate ID is matched by ID only", () => {
    expect(parse(" 3F2504E0-4F89-41D3-9A0C-0305E82C3301 ")).toEqual({
      certificateId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
      serialNumbers: []
    });
  });

  test("an openssl-style serial matches every stored spelling of it", () => {
    const parsed = parse("00:8A:1B:2C");

    expect(parsed.serialNumbers).toEqual(expect.arrayContaining(["008a1b2c", "8a1b2c", "8a1b2c".padStart(40, "0")]));
    expect(parsed.fingerprintSha1).toBeUndefined();
    expect(parsed.fingerprintSha256).toBeUndefined();
  });

  test("serial spellings are matched in both cases", () => {
    const parsed = parse("8a:1b:2c");

    expect(parsed.serialNumbers).toEqual(
      expect.arrayContaining(["8a1b2c", "8A1B2C", "8a1b2c".padStart(40, "0"), "8A1B2C".padStart(40, "0")])
    );
  });

  test("a 40-character value is looked up as a serial and as a SHA-1 thumbprint", () => {
    const parsed = parse(SHA1_HEX.toUpperCase());

    expect(parsed.serialNumbers).toContain(SHA1_HEX);
    expect(parsed.fingerprintSha1).toBe("A9:4A:8F:E5:CC:B1:9B:A6:1C:4C:08:73:D3:91:E9:87:98:2F:BB:D3");
    expect(parsed.fingerprintSha256).toBeUndefined();
  });

  test("a colon-separated SHA-256 thumbprint is normalized to the stored format", () => {
    expect(parse(SHA256_FINGERPRINT.toLowerCase()).fingerprintSha256).toBe(SHA256_FINGERPRINT);
    expect(parse(SHA256_HEX).fingerprintSha256).toBe(SHA256_FINGERPRINT);
  });

  test("space- and dash-separated values are accepted", () => {
    expect(parse("8a 1b-2c").serialNumbers).toContain("8a1b2c");
  });

  test("a hostname that is also valid hex is looked up as a serial and as a common name", () => {
    const parsed = parse("Cafe");

    expect(parsed.serialNumbers).toContain("cafe");
    expect(parsed.commonName).toBe("cafe");
  });

  test.each([["API.acme.internal"], ["Example Corp Root CA"], ["a".repeat(65)]])(
    "'%s' is looked up only as a common name, lowercased",
    (value) => {
      expect(parse(value)).toEqual({ serialNumbers: [], commonName: value.toLowerCase() });
    }
  );
});

describe("CertificateLookup.serialsOfCopies", () => {
  test("should give the matched serials' spellings the lookup did not search", () => {
    const lookup = CertificateLookup.parse("3f2504e0-4f89-41d3-9a0c-0305e82c3301");

    const serials = lookup.serialsOfCopies([{ serialNumber: "8A1B2C" }]);

    expect(serials).toEqual(expect.arrayContaining(["8A1B2C", "8a1b2c", "8a1b2c".padStart(40, "0")]));
  });

  test("should give nothing when the lookup already searched every spelling", () => {
    const lookup = CertificateLookup.parse("8a1b2c");

    const serials = lookup.serialsOfCopies([{ serialNumber: "8a1b2c".padStart(40, "0") }]);

    expect(serials).toEqual([]);
  });
});
