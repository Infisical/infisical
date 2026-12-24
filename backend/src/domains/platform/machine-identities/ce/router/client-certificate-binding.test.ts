import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { readClientCertificateHeader } from "@app/lib/certificates/client-certificate-header";
import { crypto } from "@app/lib/crypto";

import { AccessTokenClaims } from "../models/access-token-claims";

const CERT_HEADER = "x-identity-tls-cert-auth-client-cert";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const LEAF_BASE64 =
  "MIIBeTCCASCgAwIBAgIUBJEoMRXyszSwAngEpsE+7jvf8P8wCgYIKoZIzj0EAwIwHzEdMBsGA1UEAwwUVGVzdCBJbnRlcm1lZGlhdGUgQ0EwHhcNMjYxMTMwMjAyOTAwWhcNMjYxMjAyMjAyOTAwWjAnMSUwIwYDVQQDDBx0ZXN0LWNsaWVudC12aWEtaW50ZXJtZWRpYXRlMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE5AvC+w6zwJa1PbvfVFcRfs3SLDNLyydQwgK/hUAS36zOGlII2hXRm3BFhKmSInW2aT9qzzvzsfL2m5fjBRBibKMyMDAwCQYDVR0TBAIwADAOBgNVHQ8BAf8EBAMCB4AwEwYDVR0lBAwwCgYIKwYBBQUHAwIwCgYIKoZIzj0EAwIDRwAwRAIgaRNls5g0g+zQOzuYu6wFHKjEdJAvE+pEG+35BbCGAdcCIGrr9HbVjK6vFjfeC09u6Z4/DVrLPr2fBIoAirPL7h/c";

beforeAll(async () => {
  await crypto.initialize(async () => null);
});

describe("certificate-bound token with a forwarded client certificate", () => {
  test("should let an RFC 9440 header satisfy the binding of the same leaf", () => {
    // Setup
    const cnf = AccessTokenClaims.certificateConfirmation(Buffer.from(LEAF_BASE64, "base64"));

    // Action
    const clientCertificate = readClientCertificateHeader(
      { [CERT_HEADER]: `:${LEAF_BASE64}:` },
      { leafHeaderKey: CERT_HEADER }
    );

    // Assert
    expect(() =>
      AccessTokenClaims.assertCertificateBinding({ cnf, clientCertificate, messagePrefix: "Failed to authorize" })
    ).not.toThrow();
  });

  test("should let a malformed RFC 9440 header fail the binding", () => {
    // Setup
    const cnf = AccessTokenClaims.certificateConfirmation(Buffer.from(LEAF_BASE64, "base64"));

    // Action
    const clientCertificate = readClientCertificateHeader(
      { [CERT_HEADER]: ":not base64!:" },
      { leafHeaderKey: CERT_HEADER }
    );

    // Assert
    expect(() =>
      AccessTokenClaims.assertCertificateBinding({ cnf, clientCertificate, messagePrefix: "Failed to authorize" })
    ).toThrow(AuthenticationRefusedError);
  });
});
