import { describe, expect, test } from "vitest";

import { getZoneRelativeAcmeChallengeName } from "./acme-certificate-authority-fns";

describe("getZoneRelativeAcmeChallengeName", () => {
  test.each([
    { identifier: "example.com", zone: "example.com", expected: "_acme-challenge" },
    { identifier: "www.example.com", zone: "example.com", expected: "_acme-challenge.www" },
    { identifier: "a.b.example.com", zone: "example.com", expected: "_acme-challenge.a.b" },
    { identifier: "*.example.com", zone: "example.com", expected: "_acme-challenge" },
    { identifier: "*.www.example.com", zone: "example.com", expected: "_acme-challenge.www" },
    { identifier: "WWW.Example.COM.", zone: "example.com", expected: "_acme-challenge.www" },
    { identifier: "www.example.com", zone: "Example.com.", expected: "_acme-challenge.www" }
  ])("names $identifier in zone $zone $expected", ({ identifier, zone, expected }) => {
    expect(getZoneRelativeAcmeChallengeName(identifier, zone)).toBe(expected);
  });

  test.each([
    { identifier: "example.com", zone: "_acme-challenge.example.com" },
    { identifier: "www.other.com", zone: "example.com" },
    { identifier: "acorp.com", zone: "corp.com" },
    { identifier: "www.acorp.com", zone: "corp.com" }
  ])("refuses $identifier outside zone $zone", ({ identifier, zone }) => {
    expect(() => getZoneRelativeAcmeChallengeName(identifier, zone)).toThrow(
      `'${identifier}' is not inside zone '${zone}', so its challenge record can't be created there. Order '${identifier}' from a certificate authority whose DNS zone contains it.`
    );
  });
});
