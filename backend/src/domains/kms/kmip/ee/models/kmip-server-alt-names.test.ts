import { RuleViolationError } from "@app/domains/lib/errors";

import { KmipServerAltNames } from "./kmip-server-alt-names";

describe("KmipServerAltNames.forCertificate", () => {
  test.each([
    ["kmip.example.com", "dns"],
    ["localhost", "dns"],
    ["*.kmip.example.com", "dns"],
    ["10.0.0.1", "ip"],
    ["::1", "ip"]
  ])("should name %s as %s", (value, type) => {
    expect(KmipServerAltNames.fromList(value).forCertificate()).toEqual([{ type, value }]);
  });

  test.each(["admin@example.com", "https://kmip.example.com", ""])("should refuse %j", (value) => {
    expect(() => KmipServerAltNames.fromList(value).forCertificate()).toThrow(
      new RuleViolationError({
        message: `Cannot issue a KMIP server certificate for "${value}". Each hostname or IP must be a hostname (such as kmip.example.com or localhost) or an IP address.`
      })
    );
  });

  test("should split a list in order and refuse it for one bad name", () => {
    expect(KmipServerAltNames.fromList("localhost ,10.0.0.1").forCertificate()).toEqual([
      { type: "dns", value: "localhost" },
      { type: "ip", value: "10.0.0.1" }
    ]);
    expect(() => KmipServerAltNames.fromList("localhost, a b").forCertificate()).toThrow('for "a b"');
  });
});

describe("KmipServerAltNames.isValid", () => {
  test.each([
    ["", true],
    ["localhost, 10.0.0.1", true],
    ["localhost, admin@example.com", false],
    ["localhost,", false]
  ])("should answer %j with %s", (list, expected) => {
    expect(KmipServerAltNames.fromList(list).isValid()).toBe(expected);
  });
});

describe("KmipServerAltNames.fitsColumn", () => {
  test("should measure the list as it is stored", () => {
    // Setup
    const atLimit = "a".repeat(KmipServerAltNames.MAX_LENGTH);

    // Assert
    expect(KmipServerAltNames.fromList(atLimit).fitsColumn()).toBe(true);
    expect(KmipServerAltNames.fromList(`${atLimit}a`).fitsColumn()).toBe(false);
    // ",": one character given, two stored (", ").
    expect(KmipServerAltNames.fromList(`${"a".repeat(KmipServerAltNames.MAX_LENGTH - 2)},b`).fitsColumn()).toBe(false);
  });
});
