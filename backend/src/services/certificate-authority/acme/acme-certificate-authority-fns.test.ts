import { describe, expect, test } from "vitest";

import { AcmeProblemError, parseRetryAfterMs } from "./acme-certificate-authority-errors";
import { getZoneRelativeAcmeChallengeName, toAcmeErrorLogFields } from "./acme-certificate-authority-fns";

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

describe("getZoneRelativeAcmeChallengeName with CNAME delegation", () => {
  test.each([
    { target: "_acme-challenge.validation.example.net", expected: "_acme-challenge" },
    { target: "www.validation.example.net.", expected: "www" },
    { target: "_acme-challenge.www.example.com", expected: "_acme-challenge.www" }
  ])("writes a challenge delegated to $target in that zone as $expected", ({ target, expected }) => {
    const zone = target.includes("validation") ? "validation.example.net" : "example.com";
    expect(getZoneRelativeAcmeChallengeName("www.example.com", zone, target)).toBe(expected);
  });

  test.each([
    { target: "lb.vendor.net", identifier: "www.example.com", expected: "_acme-challenge.www" },
    { target: "lb.vendor.net", identifier: "*.example.com", expected: "_acme-challenge" },
    { target: "example.com", identifier: "www.example.com", expected: "_acme-challenge.www" }
  ])(
    "writes $identifier at its own challenge name when the CNAME points to $target",
    ({ target, identifier, expected }) => {
      expect(getZoneRelativeAcmeChallengeName(identifier, "example.com", target)).toBe(expected);
    }
  );

  test.each(["lb.vendor.net", "example.com"])(
    "names the CNAME target when an identifier outside the zone points to %s",
    (target) => {
      expect(() => getZoneRelativeAcmeChallengeName("www.other.com", "example.com", target)).toThrow(
        `'_acme-challenge.www.other.com' points to '${target}', which is not below zone 'example.com', so its challenge record can't be created there. Point the CNAME at a name below 'example.com', or order 'www.other.com' from a certificate authority whose DNS zone contains '${target}'.`
      );
    }
  );
});

describe("toAcmeErrorLogFields", () => {
  const directoryUrl = "https://acme.example.com/acct/s3cr3t-token/directory?key=abc123";

  test("keeps the directory URL's path and query out of the logged fields", () => {
    const fields = toAcmeErrorLogFields(
      new Error(`Attempting to read ACME directory returned error 404: ${directoryUrl}`),
      directoryUrl
    );

    expect(fields.errorName).toBe("Error");
    expect(fields.errorMessage).toContain("returned error 404");
    expect(fields.errorMessage).toContain("https://acme.example.com");
    expect(JSON.stringify(fields)).not.toContain("s3cr3t-token");
    expect(JSON.stringify(fields)).not.toContain("abc123");
  });

  test("keeps an ACME problem's HTTP status and type", () => {
    const fields = toAcmeErrorLogFields(
      new AcmeProblemError(403, "urn:ietf:params:acme:error:unauthorized", "Certificate not found"),
      directoryUrl
    );

    expect(fields).toMatchObject({
      errorMessage: "Certificate not found",
      status: 403,
      problemType: "urn:ietf:params:acme:error:unauthorized"
    });
  });

  test("keeps a transport error's code", () => {
    const err = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });

    expect(toAcmeErrorLogFields(err, directoryUrl)).toMatchObject({ code: "ECONNRESET" });
  });

  test("logs a thrown non-error value as text", () => {
    expect(toAcmeErrorLogFields("boom", directoryUrl)).toMatchObject({ errorName: "string", errorMessage: "boom" });
  });
});

describe("parseRetryAfterMs", () => {
  test.each([
    { header: "30", expected: 30_000 },
    { header: " 0 ", expected: 0 },
    { header: undefined, expected: undefined },
    { header: "", expected: undefined },
    { header: "-5", expected: undefined },
    { header: "soon", expected: undefined }
  ])("reads Retry-After $header as $expected ms", ({ header, expected }) => {
    expect(parseRetryAfterMs(header)).toBe(expected);
  });

  test("reads an HTTP date as the time left until it", () => {
    const at = new Date(Date.now() + 120_000).toUTCString();
    expect(parseRetryAfterMs(at)).toBeGreaterThan(110_000);
    expect(parseRetryAfterMs(at)).toBeLessThanOrEqual(120_000);
  });
});
