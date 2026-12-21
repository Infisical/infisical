import { extractIPDetails, IPType } from "@app/lib/ip";

import { AccessTokenPolicy, TrustedIpsSubject } from "./access-token-policy";

const WILDCARDS = [extractIPDetails("0.0.0.0/0"), extractIPDetails("::/0")];

const policy = (overrides: Partial<Parameters<typeof AccessTokenPolicy.create>[0]> = {}) =>
  AccessTokenPolicy.create({
    accessTokenTTL: 100,
    accessTokenMaxTTL: 1000,
    accessTokenNumUsesLimit: 0,
    accessTokenPeriod: 0,
    accessTokenTrustedIps: WILDCARDS,
    ...overrides
  });

describe("AccessTokenPolicy.create", () => {
  test("should refuse a TTL above a non-zero max TTL", () => {
    // Setup
    const input = { accessTokenTTL: 2000, accessTokenMaxTTL: 1000 };

    // Action
    const create = () => policy(input);

    // Assert
    expect(create).toThrow("Access token TTL cannot be greater than max TTL");
  });

  test("should accept any TTL when the max TTL is 0", () => {
    // Setup
    const input = { accessTokenTTL: 2000, accessTokenMaxTTL: 0 };

    // Action
    const created = policy(input);

    // Assert
    expect(created.accessTokenTTL).toBe(2000);
  });
});

describe("AccessTokenPolicy.update", () => {
  test("should check a lowered max TTL against the existing TTL", () => {
    // Setup
    const existing = policy({ accessTokenTTL: 600, accessTokenMaxTTL: 1000 });

    // Action
    const lowered = () => existing.update({ accessTokenMaxTTL: 500 });

    // Assert
    expect(lowered).toThrow("Access token TTL cannot be greater than max TTL");
  });

  test("should check a raised TTL against the existing max TTL", () => {
    // Setup
    const existing = policy({ accessTokenTTL: 100, accessTokenMaxTTL: 1000 });

    // Action
    const raised = () => existing.update({ accessTokenTTL: 2000 });

    // Assert
    expect(raised).toThrow("Access token TTL cannot be greater than max TTL");
  });

  test("should keep the existing TTL when only a max TTL above it is sent", () => {
    // Setup
    const existing = policy({ accessTokenTTL: 100, accessTokenMaxTTL: 1000 });

    // Action
    const updated = existing.update({ accessTokenMaxTTL: 500 });

    // Assert
    expect(updated.toJSON()).toMatchObject({ accessTokenTTL: 100, accessTokenMaxTTL: 500 });
  });

  test("should accept any TTL once the max TTL is set to 0", () => {
    // Setup
    const existing = policy({ accessTokenTTL: 100, accessTokenMaxTTL: 1000 });

    // Action
    const updated = existing.update({ accessTokenTTL: 5000, accessTokenMaxTTL: 0 });

    // Assert
    expect(updated.toJSON()).toMatchObject({ accessTokenTTL: 5000, accessTokenMaxTTL: 0 });
  });

  test("should store a sent TTL of 0 and leave the original policy unchanged", () => {
    // Setup
    const existing = policy({ accessTokenTTL: 100, accessTokenMaxTTL: 1000 });

    // Action
    const updated = existing.update({ accessTokenTTL: 0, accessTokenNumUsesLimit: 5 });

    // Assert
    expect(updated.toJSON()).toMatchObject({ accessTokenTTL: 0, accessTokenMaxTTL: 1000, accessTokenNumUsesLimit: 5 });
    expect(existing.accessTokenTTL).toBe(100);
  });

  test("should not check a stored pair when the update sends no TTL", () => {
    // Setup
    const existing = AccessTokenPolicy.restore({
      accessTokenTTL: 2000,
      accessTokenMaxTTL: 1000,
      accessTokenNumUsesLimit: 0,
      accessTokenPeriod: 0,
      accessTokenTrustedIps: WILDCARDS
    });

    // Action
    const updated = existing.update({ accessTokenNumUsesLimit: 3 });

    // Assert
    expect(updated.accessTokenNumUsesLimit).toBe(3);
  });
});

describe("AccessTokenPolicy.parseTrustedIps", () => {
  test("should refuse a non-wildcard range without IP allowlisting, naming the subject", () => {
    // Setup
    const ips = [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "10.0.0.0/8" }];

    // Action
    const parse = () =>
      AccessTokenPolicy.parseTrustedIps(ips, {
        isIpAllowlistingAllowed: false,
        subject: TrustedIpsSubject.ServiceToken
      });

    // Assert
    expect(parse).toThrow(
      "Failed to add IP access range to service token due to plan restriction. Upgrade plan to add IP access range."
    );
  });

  test("should report the plan restriction before an invalid address", () => {
    // Setup
    const ips = [{ ipAddress: "not-an-ip" }];

    // Action
    const parse = () =>
      AccessTokenPolicy.parseTrustedIps(ips, {
        isIpAllowlistingAllowed: false,
        subject: TrustedIpsSubject.AccessToken
      });

    // Assert
    expect(parse).toThrow(
      "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range."
    );
  });

  test("should refuse an invalid address when allowlisting is on and parse valid ones", () => {
    // Setup
    const options = { isIpAllowlistingAllowed: true, subject: TrustedIpsSubject.AccessToken };

    // Action
    const invalid = () => AccessTokenPolicy.parseTrustedIps([{ ipAddress: "300.1.1.1" }], options);
    const parsed = AccessTokenPolicy.parseTrustedIps([{ ipAddress: "10.0.0.0/8" }], options);

    // Assert
    expect(invalid).toThrow("The IP is not a valid IPv4, IPv6, or CIDR block");
    expect(parsed).toEqual([extractIPDetails("10.0.0.0/8")]);
  });
});

describe("AccessTokenPolicy.assertIpTrusted", () => {
  test("should let an address inside the list through and refuse one outside it", () => {
    // Setup
    const trusted = [extractIPDetails("10.0.0.0/8")];

    // Action
    const inside = () => AccessTokenPolicy.assertIpTrusted("10.1.2.3", trusted);
    const outside = () => AccessTokenPolicy.assertIpTrusted("192.168.0.1", trusted);

    // Assert
    expect(inside).not.toThrow();
    expect(outside).toThrow("You are not allowed to access this resource from the current IP address");
  });
});

describe("AccessTokenPolicy.restrictsIps", () => {
  test("should restrict with any entry other than the wildcard strings, like the legacy check", () => {
    // Setup
    const wildcardStrings = [
      { ipAddress: "0.0.0.0/0", type: IPType.IPV4 },
      { ipAddress: "::/0", type: IPType.IPV6 }
    ];

    // Action
    const results = [
      AccessTokenPolicy.restrictsIps(wildcardStrings),
      AccessTokenPolicy.restrictsIps([extractIPDetails("10.0.0.1")]),
      policy().restrictsIps(),
      AccessTokenPolicy.restrictsIps(null),
      AccessTokenPolicy.restrictsIps([])
    ];

    // Assert
    expect(results).toEqual([false, true, true, false, false]);
  });
});

describe("AccessTokenPolicy.requestedTtls", () => {
  test("should use the period as TTL with no max TTL for a periodic token", () => {
    // Setup
    const periodic = policy({ accessTokenPeriod: 60 });

    // Action
    const ttls = [periodic.requestedTtls(), policy().requestedTtls()];

    // Assert
    expect(ttls).toEqual([
      { requestedTTL: 60, requestedMaxTTL: 0 },
      { requestedTTL: 100, requestedMaxTTL: 1000 }
    ]);
  });
});

describe("AccessTokenPolicy.nonExpiring", () => {
  test("should set no TTL, use limit or period and trust every address", () => {
    // Action
    const record = AccessTokenPolicy.nonExpiring().toJSON();

    // Assert
    expect(record).toEqual({
      accessTokenTTL: 0,
      accessTokenMaxTTL: 0,
      accessTokenNumUsesLimit: 0,
      accessTokenPeriod: 0,
      accessTokenTrustedIps: WILDCARDS
    });
  });
});
