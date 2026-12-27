import { RuleViolationError } from "@app/domains/lib/errors";

import { buildKmipIssuingCa } from "../testing/kmip-issuing-ca-fixture";

const DAY_MS = 24 * 60 * 60 * 1000;

const notBefore = new Date("2026-01-01T00:00:00Z");
const notAfter = new Date("2027-01-01T00:00:00Z");

describe("KmipIssuingCa.validityFor", () => {
  test("should run from now for the given time, without a clock skew allowance", async () => {
    // Setup
    const { ca } = await buildKmipIssuingCa("Server", { notBefore, notAfter });
    const now = new Date("2026-06-01T00:00:00Z");

    // Action
    const validity = ca.validityFor(DAY_MS, now);

    // Assert
    expect(validity).toEqual({ notBefore: now, notAfter: new Date("2026-06-02T00:00:00Z") });
  });

  test("should allow a certificate that ends exactly when the CA does", async () => {
    // Setup
    const { ca } = await buildKmipIssuingCa("Server", { notBefore, notAfter });

    // Action
    const validity = ca.validityFor(notAfter.getTime() - notBefore.getTime(), notBefore);

    // Assert
    expect(validity).toEqual({ notBefore, notAfter });
  });

  test.each([
    [
      "before the CA is valid",
      new Date(notBefore.getTime() - 1),
      DAY_MS,
      "notBefore date is before CA certificate's notBefore date"
    ],
    ["that ends before it starts", new Date("2026-06-01T00:00:00Z"), -1, "notBefore date is after notAfter date"],
    [
      "that outlives the CA",
      new Date(notAfter.getTime() - 1),
      2,
      "notAfter date is after CA certificate's notAfter date"
    ]
  ])("should refuse a certificate %s", async (_, now, ttlMs, message) => {
    // Setup
    const { ca } = await buildKmipIssuingCa("Server", { notBefore, notAfter });

    // Assert
    expect(() => ca.validityFor(ttlMs, now)).toThrow(new RuleViolationError({ message }));
  });
});

describe("KmipIssuingCa chains", () => {
  test("should put the CA certificate above the root in both chains", async () => {
    // Setup
    const { ca, certificate, root } = await buildKmipIssuingCa("Server");

    // Action
    const chains = [ca.trustChain(), ca.issuedCertificateChain()];

    // Assert
    const expected = `${certificate.toString("pem")}\n${root.toString("pem")}`.trim();
    expect(chains).toEqual([expected, expected]);
  });
});
