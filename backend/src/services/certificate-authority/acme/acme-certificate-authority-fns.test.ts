import { describe, expect, test } from "vitest";

import { AcmeProblemError } from "./acme-certificate-authority-errors";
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
