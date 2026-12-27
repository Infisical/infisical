import { RuleViolationError } from "@app/domains/lib/errors";

import { KmipServerCertificateTtl } from "./kmip-server-certificate-ttl";

const HOUR_MS = 60 * 60 * 1000;

describe("KmipServerCertificateTtl.create", () => {
  test.each([
    ["1h", HOUR_MS],
    ["30d", 30 * 24 * HOUR_MS]
  ])("should accept %s", (ttl, milliseconds) => {
    expect(KmipServerCertificateTtl.create(ttl).milliseconds).toBe(milliseconds);
  });

  test("should accept its own default", () => {
    expect(KmipServerCertificateTtl.create(KmipServerCertificateTtl.DEFAULT).milliseconds).toBeGreaterThan(HOUR_MS);
  });

  test.each([
    ["1m", "KMIP server certificate TTL '1m' is below the 1 hour minimum. Update the server's TTL before connecting."],
    [
      "59m",
      "KMIP server certificate TTL '59m' is below the 1 hour minimum. Update the server's TTL before connecting."
    ],
    [
      "-1d",
      "KMIP server certificate TTL '-1d' is below the 1 hour minimum. Update the server's TTL before connecting."
    ],
    ["soon", "KMIP server certificate TTL 'soon' is not a valid duration."],
    ["", "KMIP server certificate TTL '' is not a valid duration."]
  ])("should refuse %j", (ttl, message) => {
    expect(() => KmipServerCertificateTtl.create(ttl)).toThrow(new RuleViolationError({ message }));
  });
});

describe("KmipServerCertificateTtl.isAtLeastFloor", () => {
  test.each([
    ["1h", true],
    ["1y", true],
    ["59m", false],
    ["1m", false],
    ["soon", false],
    ["", false]
  ])("should answer %j with %s", (ttl, expected) => {
    expect(KmipServerCertificateTtl.isAtLeastFloor(ttl)).toBe(expected);
  });
});
