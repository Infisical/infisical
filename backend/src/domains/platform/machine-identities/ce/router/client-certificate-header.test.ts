import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { crypto } from "@app/lib/crypto";

import { AccessTokenClaims } from "../models/access-token-claims";
import { readClientCertificateHeader } from "./client-certificate-header";

const CERT_HEADER = "x-identity-tls-cert-auth-client-cert";
const CHAIN_HEADER = "x-identity-tls-cert-auth-client-cert-chain";

const configState = vi.hoisted(() => ({
  leafHeaderKey: "x-identity-tls-cert-auth-client-cert",
  chainHeaderKey: undefined as string | undefined
}));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({
    IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_HEADER_KEY: configState.leafHeaderKey,
    IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_CHAIN_HEADER_KEY: configState.chainHeaderKey
  })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const LEAF_BASE64 =
  "MIIBeTCCASCgAwIBAgIUBJEoMRXyszSwAngEpsE+7jvf8P8wCgYIKoZIzj0EAwIwHzEdMBsGA1UEAwwUVGVzdCBJbnRlcm1lZGlhdGUgQ0EwHhcNMjYxMTMwMjAyOTAwWhcNMjYxMjAyMjAyOTAwWjAnMSUwIwYDVQQDDBx0ZXN0LWNsaWVudC12aWEtaW50ZXJtZWRpYXRlMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE5AvC+w6zwJa1PbvfVFcRfs3SLDNLyydQwgK/hUAS36zOGlII2hXRm3BFhKmSInW2aT9qzzvzsfL2m5fjBRBibKMyMDAwCQYDVR0TBAIwADAOBgNVHQ8BAf8EBAMCB4AwEwYDVR0lBAwwCgYIKwYBBQUHAwIwCgYIKoZIzj0EAwIDRwAwRAIgaRNls5g0g+zQOzuYu6wFHKjEdJAvE+pEG+35BbCGAdcCIGrr9HbVjK6vFjfeC09u6Z4/DVrLPr2fBIoAirPL7h/c";
const INTERMEDIATE_BASE64 =
  "MIIBYDCCAQegAwIBAgIUWp/lGlbEgzlspQ8St5ngh7qGAm4wCgYIKoZIzj0EAwIwGjEYMBYGA1UEAwwPVGVzdCBVbmtub3duIENBMB4XDTI2MTEzMDIwMjkwMFoXDTI2MTIwMjIwMjkwMFowHzEdMBsGA1UEAwwUVGVzdCBJbnRlcm1lZGlhdGUgQ0EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQeGtrpNz22zCWZhtWwqvYYWNVnl0wLrGzLJlWHEK3NNLN0DdDpY4HSf+xotNxG7+xvB85EcaztX4P2JEgj+LAdoyYwJDASBgNVHRMBAf8ECDAGAQH/AgEAMA4GA1UdDwEB/wQEAwIBBjAKBggqhkjOPQQDAgNHADBEAiA7K8rhgbbGnO3WlOVwoIgAyiqPD+T7Sg/Nn8DwdsgcwwIgLBp9CHxHDXVWDdIEl389qcSwy5mLGKS/yqcbdrr6Zzg=";

const derOfPem = (pem: string) => new crypto.nativeCrypto.X509Certificate(pem).raw;
const splitPemChain = (chain: string) =>
  chain.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];

beforeAll(async () => {
  await crypto.initialize(async () => null);
});

afterEach(() => {
  configState.chainHeaderKey = undefined;
  configState.leafHeaderKey = CERT_HEADER;
});

describe("readClientCertificateHeader", () => {
  test("should return undefined when the header is absent", () => {
    // Setup
    const headers = {};

    // Action
    const result = readClientCertificateHeader(headers);

    // Assert
    expect(result).toBeUndefined();
  });

  test("should return a URL-encoded PEM chain unchanged", () => {
    // Setup
    const urlEncoded = encodeURIComponent(`-----BEGIN CERTIFICATE-----\n${LEAF_BASE64}\n-----END CERTIFICATE-----`);

    // Action
    const result = readClientCertificateHeader({ [CERT_HEADER]: urlEncoded });

    // Assert
    expect(result).toBe(urlEncoded);
  });

  test("should convert an RFC 9440 leaf to PEM", () => {
    // Setup
    const headers = { [CERT_HEADER]: `:${LEAF_BASE64}:` };

    // Action
    const result = readClientCertificateHeader(headers);

    // Assert
    expect(splitPemChain(result ?? "").map((pem) => derOfPem(pem))).toEqual([Buffer.from(LEAF_BASE64, "base64")]);
  });

  test("should append the RFC 9440 chain after the leaf when its header key is configured", () => {
    // Setup
    configState.chainHeaderKey = CHAIN_HEADER;
    const headers = {
      [CERT_HEADER]: `:${LEAF_BASE64}:`,
      [CHAIN_HEADER]: `:${INTERMEDIATE_BASE64}:, :${INTERMEDIATE_BASE64}:`
    };

    // Action
    const result = readClientCertificateHeader(headers);

    // Assert
    expect(splitPemChain(result ?? "").map((pem) => derOfPem(pem))).toEqual([
      Buffer.from(LEAF_BASE64, "base64"),
      Buffer.from(INTERMEDIATE_BASE64, "base64"),
      Buffer.from(INTERMEDIATE_BASE64, "base64")
    ]);
  });

  test("should read headers whose configured keys are mixed case", () => {
    // Setup
    configState.leafHeaderKey = "X-Identity-TLS-Cert-Auth-Client-Cert";
    configState.chainHeaderKey = "X-Identity-TLS-Cert-Auth-Client-Cert-Chain";
    const headers = { [CERT_HEADER]: `:${LEAF_BASE64}:`, [CHAIN_HEADER]: `:${INTERMEDIATE_BASE64}:` };

    // Action
    const result = readClientCertificateHeader(headers);

    // Assert
    expect(splitPemChain(result ?? "")).toHaveLength(2);
  });

  test("should ignore the chain header when its header key is not configured", () => {
    // Setup
    const headers = { [CERT_HEADER]: `:${LEAF_BASE64}:`, [CHAIN_HEADER]: `:${INTERMEDIATE_BASE64}:` };

    // Action
    const result = readClientCertificateHeader(headers);

    // Assert
    expect(splitPemChain(result ?? "")).toHaveLength(1);
  });

  test("should treat an empty chain header as no intermediates", () => {
    // Setup
    configState.chainHeaderKey = CHAIN_HEADER;
    const headers = { [CERT_HEADER]: `:${LEAF_BASE64}:`, [CHAIN_HEADER]: "" };

    // Action
    const result = readClientCertificateHeader(headers);

    // Assert
    expect(splitPemChain(result ?? "")).toHaveLength(1);
  });

  test.each([
    ["a leaf that is not base64", ":not base64!:", undefined],
    ["an empty leaf", "::", undefined],
    ["a malformed chain item", `:${LEAF_BASE64}:`, `:${INTERMEDIATE_BASE64}:, garbage`]
  ])("should return the leaf header unchanged for %s", (_, leaf, chain) => {
    // Setup
    configState.chainHeaderKey = CHAIN_HEADER;
    const headers = chain === undefined ? { [CERT_HEADER]: leaf } : { [CERT_HEADER]: leaf, [CHAIN_HEADER]: chain };

    // Action
    const result = readClientCertificateHeader(headers);

    // Assert
    expect(result).toBe(leaf);
  });

  test("should let an RFC 9440 header satisfy the binding of the same leaf", () => {
    // Setup
    const cnf = AccessTokenClaims.certificateConfirmation(Buffer.from(LEAF_BASE64, "base64"));

    // Action
    const clientCertificate = readClientCertificateHeader({ [CERT_HEADER]: `:${LEAF_BASE64}:` });

    // Assert
    expect(() =>
      AccessTokenClaims.assertCertificateBinding({ cnf, clientCertificate, messagePrefix: "Failed to authorize" })
    ).not.toThrow();
  });

  test("should let a malformed RFC 9440 header fail the binding", () => {
    // Setup
    const cnf = AccessTokenClaims.certificateConfirmation(Buffer.from(LEAF_BASE64, "base64"));

    // Action
    const clientCertificate = readClientCertificateHeader({ [CERT_HEADER]: ":not base64!:" });

    // Assert
    expect(() =>
      AccessTokenClaims.assertCertificateBinding({ cnf, clientCertificate, messagePrefix: "Failed to authorize" })
    ).toThrow(AuthenticationRefusedError);
  });
});
