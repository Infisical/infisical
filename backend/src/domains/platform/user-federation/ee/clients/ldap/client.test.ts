import { describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { createSelfSignedCert } from "@app/lib/validator/dns-rebinding.test-utils";

import { LdapClient } from "./client";
import { isValidLdapFilter, sanitizeLdapConfigAuditFields } from "./helpers";

vi.mock("@app/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const ldapClient = new LdapClient({ isCloud: false });

describe("LdapClient.buildTlsOptions", () => {
  test("should return nothing when the server has no TLS material", () => {
    // Setup
    const server = { url: "ldaps://ldap.example.com" };

    // Action
    const options = ldapClient.buildTlsOptions(server);

    // Assert
    expect(options).toBeUndefined();
  });

  test("should trust the configured CA without sending SNI", () => {
    // Setup
    const { cert } = createSelfSignedCert("ldap.example.com");

    // Action
    const options = ldapClient.buildTlsOptions({ url: "ldaps://ldap.example.com", caCert: cert });

    // Assert
    expect(options).toEqual({ ca: [cert] });
  });

  test("should send the client certificate and key with the host name as SNI for mTLS", () => {
    // Setup
    const { cert, key } = createSelfSignedCert("ldap.example.com");

    // Action
    const options = ldapClient.buildTlsOptions({
      url: "ldaps://ldap.example.com:636",
      clientCertificate: cert,
      clientKeyCertificate: key
    });

    // Assert
    expect(options).toEqual({ cert, key, servername: "ldap.example.com" });
  });

  test("should leave SNI out for mTLS against an IP address", () => {
    // Setup
    const { cert, key } = createSelfSignedCert("ldap.example.com");

    // Action
    const options = ldapClient.buildTlsOptions({
      url: "ldaps://[2606:4700:4700::1111]:636",
      clientCertificate: cert,
      clientKeyCertificate: key
    });

    // Assert
    expect(options).toEqual({ cert, key });
  });

  test.each([
    ["caCert", "Invalid CA Certificate. Expected a PEM-encoded X.509 certificate."],
    ["clientCertificate", "Invalid Client Certificate. Expected a PEM-encoded X.509 certificate."],
    ["clientKeyCertificate", "Invalid Client Private Key. Expected a PEM-encoded private key."]
  ])("should refuse an unparsable %s", (field, message) => {
    // Setup
    const server = { url: "ldaps://ldap.example.com", [field]: "not a pem" };

    // Action
    const build = () => ldapClient.buildTlsOptions(server);

    // Assert
    expect(build).toThrow(RuleViolationError);
    expect(build).toThrow(message);
  });
});

describe("isValidLdapFilter", () => {
  test("should accept a well-formed filter", () => {
    expect(isValidLdapFilter("(|(memberUid=jane)(member=cn=jane,dc=example,dc=com))")).toBe(true);
  });

  test("should refuse a filter with unbalanced parentheses", () => {
    expect(isValidLdapFilter("(cn=jane")).toBe(false);
  });
});

describe("sanitizeLdapConfigAuditFields", () => {
  test("should drop the credentials, path and query values of the server URL", () => {
    // Action
    const sanitized = sanitizeLdapConfigAuditFields({
      isActive: true,
      url: "ldaps://admin:secret@ldap.example.com/dc=example?token=abc"
    });

    // Assert
    expect(sanitized.isActive).toBe(true);
    expect(sanitized.url).not.toContain("secret");
    expect(sanitized.url).not.toContain("abc");
    expect(sanitized.url).toContain("ldap.example.com");
  });

  test("should leave fields without a URL as they are", () => {
    // Setup
    const fields = { isActive: false, searchBase: "dc=example" };

    // Action
    const sanitized = sanitizeLdapConfigAuditFields(fields);

    // Assert
    expect(sanitized).toBe(fields);
  });
});
