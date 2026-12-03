import dns from "node:dns/promises";
import { describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { createSelfSignedCert } from "@app/lib/validator/dns-rebinding.test-utils";

import { LdapClient } from "./client";
import { isValidLdapFilter } from "./helpers";

vi.mock("@app/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ isDevelopmentMode: false, ALLOW_INTERNAL_IP_CONNECTIONS: false })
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

// Literal IPs keep these hermetic: the validator skips the DNS lookup for them.
describe("LdapClient.assertUrlAllowed", () => {
  test("should refuse a private address", async () => {
    // Action
    const result = ldapClient.assertUrlAllowed("ldap://127.0.0.1:389");

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Local IPs not allowed as URL" }));
  });

  test("should reject with the resolver's error when the hostname does not resolve", async () => {
    // Setup
    vi.spyOn(dns, "lookup").mockRejectedValueOnce(
      Object.assign(new Error("getaddrinfo ENOTFOUND ldap.example.com"), { code: "ENOTFOUND" })
    );

    // Action
    const result = ldapClient.assertUrlAllowed("ldap://ldap.example.com:389");

    // Assert
    await expect(result).rejects.toMatchObject({ code: "ENOTFOUND" });
    await expect(result).rejects.not.toBeInstanceOf(RuleViolationError);
  });

  test("should allow a public address", async () => {
    // Action
    const result = ldapClient.assertUrlAllowed("ldap://8.8.8.8:389");

    // Assert
    await expect(result).resolves.toBeUndefined();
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
