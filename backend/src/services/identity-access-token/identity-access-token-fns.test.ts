import jwt from "jsonwebtoken";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import { crypto } from "@app/lib/crypto";
import { UnauthorizedError } from "@app/lib/errors";

import {
  assertCertificateBinding,
  assertJwtNotExpired,
  computeCertificateThumbprint,
  computeIssuedTtl,
  computePerTokenMarkerExpiry,
  computeReseededUsesRemainingTtl,
  computeRevocationVerdictFingerprint,
  computeSingleIssuanceTtlCap,
  computeTokenAuthRevokeMarkerExpiry,
  computeUsesRemainingTtl,
  evaluateRevocationMarkers,
  hasLegacyTokenWithoutExpExceededMaxAge,
  IDENTITY_REVOCATION_MARKER_SKEW_SECONDS,
  isMembershipDenyReason,
  isReversibleDenyReason,
  readClientCertificateHeader
} from "./identity-access-token-fns";
import { CERTIFICATE_THUMBPRINT_CLAIM } from "./identity-access-token-types";

const MAX_AGE = 7_776_000;
const NOW = 1_700_000_000;
const ENFORCED_AT = new Date("2026-05-04T00:00:00.000Z");
const CERT_HEADER = "x-identity-tls-cert-auth-client-cert";
const CHAIN_HEADER = "x-identity-tls-cert-auth-client-cert-chain";

const configState = vi.hoisted(() => ({
  leafHeaderKey: "x-identity-tls-cert-auth-client-cert",
  chainHeaderKey: undefined as string | undefined
}));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({
    MAX_MACHINE_IDENTITY_TOKEN_AGE: MAX_AGE,
    IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_HEADER_KEY: configState.leafHeaderKey,
    IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_CHAIN_HEADER_KEY: configState.chainHeaderKey
  })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

describe("computeIssuedTtl", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("at issuance (creationEpoch === nowSeconds)", () => {
    test("requestedTTL=0 and maxTTL=0 returns MAX_AGE", () => {
      expect(computeIssuedTtl({ requestedTTL: 0, maxTTL: 0, creationEpoch: NOW, nowSeconds: NOW })).toBe(MAX_AGE);
    });

    test("requestedTTL larger than MAX_AGE is capped to MAX_AGE", () => {
      expect(computeIssuedTtl({ requestedTTL: MAX_AGE + 10_000, maxTTL: 0, creationEpoch: NOW, nowSeconds: NOW })).toBe(
        MAX_AGE
      );
    });

    test("maxTTL > MAX_AGE is allowed; ceiling still binds the per-issuance JWT", () => {
      expect(computeIssuedTtl({ requestedTTL: 0, maxTTL: MAX_AGE + 50_000, creationEpoch: NOW, nowSeconds: NOW })).toBe(
        MAX_AGE
      );
    });

    test("requestedTTL=600 with maxTTL=3600 returns 600 (requested wins)", () => {
      expect(computeIssuedTtl({ requestedTTL: 600, maxTTL: 3600, creationEpoch: NOW, nowSeconds: NOW })).toBe(600);
    });

    test("maxTTL wins when smaller than requestedTTL (pathological config)", () => {
      expect(computeIssuedTtl({ requestedTTL: 3600, maxTTL: 600, creationEpoch: NOW, nowSeconds: NOW })).toBe(600);
    });
  });

  describe("at renewal (nowSeconds > creationEpoch)", () => {
    test("budget shrinks as time elapses; remainingBudget binds when smaller than requestedTTL", () => {
      // 1h elapsed of a 24h budget; 23h remaining; requested 5h → 5h wins
      const oneHour = 3600;
      const result = computeIssuedTtl({
        requestedTTL: 5 * oneHour,
        maxTTL: 24 * oneHour,
        creationEpoch: NOW,
        nowSeconds: NOW + oneHour
      });
      expect(result).toBe(5 * oneHour);
    });

    test("remainingBudget binds when smaller than requestedTTL near end of life", () => {
      // 23h elapsed of a 24h budget; only 1h remaining; requested 5h → 1h wins
      const oneHour = 3600;
      const result = computeIssuedTtl({
        requestedTTL: 5 * oneHour,
        maxTTL: 24 * oneHour,
        creationEpoch: NOW,
        nowSeconds: NOW + 23 * oneHour
      });
      expect(result).toBe(oneHour);
    });

    test("returns 0 exactly at budget exhaustion", () => {
      const maxTTL = 86_400;
      const result = computeIssuedTtl({
        requestedTTL: 3600,
        maxTTL,
        creationEpoch: NOW,
        nowSeconds: NOW + maxTTL
      });
      expect(result).toBe(0);
    });

    test("returns negative past budget exhaustion (caller rejects on <= 0)", () => {
      const maxTTL = 86_400;
      const result = computeIssuedTtl({
        requestedTTL: 3600,
        maxTTL,
        creationEpoch: NOW,
        nowSeconds: NOW + maxTTL + 60
      });
      expect(result).toBeLessThan(0);
    });

    test("maxTTL > ceiling: each renewed JWT is ceiling-bounded; budget keeps decaying", () => {
      // 180d budget, 90d ceiling, 30d elapsed → 150d remaining → ceiling (90d) wins
      const day = 86_400;
      const result = computeIssuedTtl({
        requestedTTL: 0,
        maxTTL: 180 * day,
        creationEpoch: NOW,
        nowSeconds: NOW + 30 * day
      });
      expect(result).toBe(MAX_AGE);
    });

    test("maxTTL=0 means no budget cap; pure (requested, ceiling) min", () => {
      const result = computeIssuedTtl({
        requestedTTL: 600,
        maxTTL: 0,
        creationEpoch: NOW,
        nowSeconds: NOW + 1_000_000
      });
      expect(result).toBe(600);
    });
  });
});

describe("hasLegacyTokenWithoutExpExceededMaxAge", () => {
  test("does not apply to JWTs that already have exp", () => {
    expect(
      hasLegacyTokenWithoutExpExceededMaxAge({
        exp: NOW,
        enforcedAt: ENFORCED_AT,
        maxAgeSeconds: MAX_AGE,
        nowMs: ENFORCED_AT.getTime() + MAX_AGE * 1000 + 1
      })
    ).toBe(false);
  });

  test("keeps no-exp legacy JWTs valid until deployment plus max age", () => {
    expect(
      hasLegacyTokenWithoutExpExceededMaxAge({
        enforcedAt: ENFORCED_AT,
        maxAgeSeconds: MAX_AGE,
        nowMs: ENFORCED_AT.getTime() + MAX_AGE * 1000
      })
    ).toBe(false);
  });

  test("expires no-exp legacy JWTs after deployment plus max age", () => {
    expect(
      hasLegacyTokenWithoutExpExceededMaxAge({
        enforcedAt: ENFORCED_AT,
        maxAgeSeconds: MAX_AGE,
        nowMs: ENFORCED_AT.getTime() + MAX_AGE * 1000 + 1
      })
    ).toBe(true);
  });
});

describe("computeSingleIssuanceTtlCap", () => {
  test("returns the requested TTL when below the ceiling", () => {
    expect(computeSingleIssuanceTtlCap({ requestedTTL: 3600, accessTokenPeriod: 0 })).toBe(3600);
  });

  test("caps the requested TTL at the ceiling", () => {
    expect(computeSingleIssuanceTtlCap({ requestedTTL: MAX_AGE + 10_000, accessTokenPeriod: 0 })).toBe(MAX_AGE);
  });

  test("falls back to the ceiling when TTL is unset (the true worst case)", () => {
    expect(computeSingleIssuanceTtlCap({ requestedTTL: 0, accessTokenPeriod: 0 })).toBe(MAX_AGE);
  });

  test("periodic mode uses period as the effective TTL", () => {
    expect(computeSingleIssuanceTtlCap({ requestedTTL: 0, accessTokenPeriod: 900 })).toBe(900);
  });
});

describe("computeUsesRemainingTtl", () => {
  test("outlives the JWT by the skew so an in-flight request still finds its counter", () => {
    expect(computeUsesRemainingTtl(3600)).toBe(3600 + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS);
  });
});

describe("computeReseededUsesRemainingTtl", () => {
  const ENFORCED_AT_SECONDS = Math.floor(ENFORCED_AT.getTime() / 1000);
  const THIRTY_DAYS = 30 * 24 * 60 * 60;

  test("lasts until the maxTTL budget runs out when a renewed JWT can outlive the presented one", () => {
    expect(
      computeReseededUsesRemainingTtl({
        exp: NOW + 600,
        accessTokenMaxTTL: 7200,
        creationEpoch: NOW - 1800,
        legacyEnforcedAt: ENFORCED_AT,
        nowSeconds: NOW
      })
    ).toBe(5400 + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS);
  });

  test("falls back to the ceiling when the token has no maxTTL", () => {
    expect(
      computeReseededUsesRemainingTtl({
        exp: NOW + 3600,
        accessTokenMaxTTL: 0,
        creationEpoch: NOW,
        legacyEnforcedAt: ENFORCED_AT,
        nowSeconds: NOW
      })
    ).toBe(MAX_AGE + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS);
  });

  test("never exceeds the ceiling even with a larger maxTTL budget", () => {
    expect(
      computeReseededUsesRemainingTtl({
        exp: NOW + 3600,
        accessTokenMaxTTL: MAX_AGE * 2,
        creationEpoch: NOW,
        legacyEnforcedAt: ENFORCED_AT,
        nowSeconds: NOW
      })
    ).toBe(MAX_AGE + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS);
  });

  test("covers the presented JWT once the maxTTL budget is spent", () => {
    expect(
      computeReseededUsesRemainingTtl({
        exp: NOW + 60,
        accessTokenMaxTTL: 600,
        creationEpoch: NOW - 900,
        legacyEnforcedAt: ENFORCED_AT,
        nowSeconds: NOW
      })
    ).toBe(60 + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS);
  });

  test("stays positive when every JWT for the token is past its deadline", () => {
    expect(
      computeReseededUsesRemainingTtl({
        exp: NOW,
        accessTokenMaxTTL: 600,
        creationEpoch: NOW - 900,
        legacyEnforcedAt: ENFORCED_AT,
        nowSeconds: NOW
      })
    ).toBe(1 + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS);
  });

  test("covers the legacy window for a JWT with no exp, even after its maxTTL budget is spent", () => {
    expect(
      computeReseededUsesRemainingTtl({
        accessTokenMaxTTL: 7200,
        creationEpoch: ENFORCED_AT_SECONDS - 365 * 24 * 60 * 60,
        legacyEnforcedAt: ENFORCED_AT,
        nowSeconds: ENFORCED_AT_SECONDS + THIRTY_DAYS
      })
    ).toBe(MAX_AGE - THIRTY_DAYS + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS);
  });
});

describe("assertJwtNotExpired", () => {
  test("throws the jwt.verify expiry error from the exp second onward", () => {
    expect(() => assertJwtNotExpired({ exp: NOW, nowSeconds: NOW })).toThrow(jwt.TokenExpiredError);
    expect(() => assertJwtNotExpired({ exp: NOW, nowSeconds: NOW })).toThrow("jwt expired");
    expect(() => assertJwtNotExpired({ exp: NOW + 1, nowSeconds: NOW })).not.toThrow();
  });

  test("passes a legacy JWT with no exp", () => {
    expect(() => assertJwtNotExpired({ nowSeconds: NOW })).not.toThrow();
  });
});

describe("computePerTokenMarkerExpiry", () => {
  test("tightens a short-TTL / large-maxTTL token to exp + one issuance TTL + skew", () => {
    const twoHours = 7200;
    const thirtyDays = 2_592_000;
    const exp = NOW + twoHours;
    const result = computePerTokenMarkerExpiry({
      exp,
      requestedTTL: twoHours,
      accessTokenMaxTTL: thirtyDays,
      accessTokenPeriod: 0,
      creationEpoch: NOW,
      nowSeconds: NOW
    });
    // min(exp + 2h, creationEpoch + 30d) = exp + 2h; plus skew.
    expect(result).toEqual(new Date((exp + twoHours + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS) * 1000));
  });

  test("clamps to the legacy creationEpoch+maxTTL upper bound plus skew", () => {
    const oneHour = 3600;
    const exp = NOW + oneHour;
    const result = computePerTokenMarkerExpiry({
      exp,
      // A huge requested TTL would push exp+cap past the maxTTL budget; the clamp wins.
      requestedTTL: MAX_AGE,
      accessTokenMaxTTL: oneHour + 60,
      accessTokenPeriod: 0,
      creationEpoch: NOW,
      nowSeconds: NOW
    });
    expect(result).toEqual(new Date((NOW + oneHour + 60 + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS) * 1000));
  });

  test("keeps the ~90d marker for maxTTL=0/TTL=0 tokens (irreducible)", () => {
    const exp = NOW + MAX_AGE;
    const result = computePerTokenMarkerExpiry({
      exp,
      requestedTTL: 0,
      accessTokenMaxTTL: 0,
      accessTokenPeriod: 0,
      creationEpoch: NOW,
      nowSeconds: NOW
    });
    // min(exp + ceiling, now + ceiling) = now + ceiling; plus skew.
    expect(result).toEqual(new Date((NOW + MAX_AGE + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS) * 1000));
  });

  test("falls back to the legacy bound (no skew) when exp is absent", () => {
    const result = computePerTokenMarkerExpiry({
      exp: undefined,
      requestedTTL: 3600,
      accessTokenMaxTTL: 7200,
      accessTokenPeriod: 0,
      creationEpoch: NOW,
      nowSeconds: NOW
    });
    expect(result).toEqual(new Date((NOW + 7200) * 1000));
  });
});

describe("computeTokenAuthRevokeMarkerExpiry", () => {
  test("anchors on now + single-issuance cap when maxTTL=0", () => {
    const result = computeTokenAuthRevokeMarkerExpiry({
      accessTokenTTL: 3600,
      accessTokenMaxTTL: 0,
      accessTokenPeriod: 0,
      createdAtMs: (NOW - 100) * 1000,
      nowSeconds: NOW
    });
    expect(result).toEqual(new Date((NOW + 3600 + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS) * 1000));
  });

  test("clamps to createdAt+maxTTL when that is sooner than now + cap", () => {
    const createdAt = NOW - 1000;
    const result = computeTokenAuthRevokeMarkerExpiry({
      accessTokenTTL: MAX_AGE,
      accessTokenMaxTTL: 2000,
      accessTokenPeriod: 0,
      createdAtMs: createdAt * 1000,
      nowSeconds: NOW
    });
    // min(createdAt + 2000, now + MAX_AGE) = createdAt + 2000; plus skew.
    expect(result).toEqual(new Date((createdAt + 2000 + IDENTITY_REVOCATION_MARKER_SKEW_SECONDS) * 1000));
  });
});

describe("computeRevocationVerdictFingerprint", () => {
  test("is stable for the same tuple and differs when iat changes", () => {
    const base = { tokenId: "t1", issuedAtMs: 1000, clientSecretId: "cs", authMethod: "universal-auth" };
    expect(computeRevocationVerdictFingerprint(base)).toBe(computeRevocationVerdictFingerprint({ ...base }));
    // A renewed JWT reuses the jti (tokenId) but carries a fresh iat.
    expect(computeRevocationVerdictFingerprint(base)).not.toBe(
      computeRevocationVerdictFingerprint({ ...base, issuedAtMs: 2000 })
    );
  });

  test("differs across token id, client secret, and auth method", () => {
    const base = { tokenId: "t1", issuedAtMs: 1000, clientSecretId: "cs", authMethod: "universal-auth" };
    expect(computeRevocationVerdictFingerprint(base)).not.toBe(
      computeRevocationVerdictFingerprint({ ...base, tokenId: "t2" })
    );
    expect(computeRevocationVerdictFingerprint(base)).not.toBe(
      computeRevocationVerdictFingerprint({ ...base, clientSecretId: "cs2" })
    );
    expect(computeRevocationVerdictFingerprint(base)).not.toBe(
      computeRevocationVerdictFingerprint({ ...base, authMethod: "oidc-auth" })
    );
  });
});

describe("evaluateRevocationMarkers", () => {
  const base = {
    tokenId: "token-id",
    identityId: "identity-id",
    issuedAtMs: NOW * 1000,
    clientSecretId: "cs-id",
    authMethod: "universal-auth"
  };

  test("returns null when no marker matches", () => {
    expect(evaluateRevocationMarkers({ ...base, markers: [] })).toBeNull();
  });

  test("denies a per-token marker matching the token id", () => {
    expect(
      evaluateRevocationMarkers({
        ...base,
        markers: [{ id: "token-id", identityId: "identity-id", createdAt: new Date(NOW * 1000), scope: null }]
      })
    ).toBe("token");
  });

  test("denies an identity-wide marker only for tokens issued before revokedAt", () => {
    const revokedAfter = { id: "identity-id", identityId: "identity-id", createdAt: new Date((NOW + 10) * 1000) };
    const revokedBefore = { id: "identity-id", identityId: "identity-id", createdAt: new Date((NOW - 10) * 1000) };
    expect(evaluateRevocationMarkers({ ...base, markers: [{ ...revokedAfter, scope: null }] })).toBe("identity");
    expect(evaluateRevocationMarkers({ ...base, markers: [{ ...revokedBefore, scope: null }] })).toBeNull();
  });

  test("denies scoped markers by client secret and auth method", () => {
    const revokedAt = new Date((NOW + 10) * 1000);
    expect(
      evaluateRevocationMarkers({
        ...base,
        markers: [{ id: "uuid", identityId: "identity-id", createdAt: revokedAt, revokedAt, scope: "cs-id" }]
      })
    ).toBe("client-secret");
    expect(
      evaluateRevocationMarkers({
        ...base,
        markers: [{ id: "uuid", identityId: "identity-id", createdAt: revokedAt, revokedAt, scope: "universal-auth" }]
      })
    ).toBe("auth-method");
  });

  test("denies org-scoped membership markers only for matching orgId", () => {
    const revokedAt = new Date((NOW + 10) * 1000);
    expect(
      evaluateRevocationMarkers({
        ...base,
        orgId: "org-id",
        markers: [{ id: "uuid", identityId: "identity-id", createdAt: revokedAt, revokedAt, scope: "org-id" }]
      })
    ).toBe("org-membership");
    expect(
      evaluateRevocationMarkers({
        ...base,
        orgId: "other-org",
        markers: [{ id: "uuid", identityId: "identity-id", createdAt: revokedAt, revokedAt, scope: "org-id" }]
      })
    ).toBeNull();
    expect(
      evaluateRevocationMarkers({
        ...base,
        orgId: "org-id",
        markers: [{ id: "uuid", identityId: "identity-id", createdAt: new Date((NOW - 10) * 1000), scope: "org-id" }]
      })
    ).toBeNull();
  });
});

describe("isMembershipDenyReason", () => {
  test("marks only the membership-derived reasons as reversible", () => {
    expect(isMembershipDenyReason("org-membership")).toBe(true);
    expect(isMembershipDenyReason("org-membership-inactive")).toBe(true);
    expect(isMembershipDenyReason("token")).toBe(false);
    expect(isMembershipDenyReason("identity")).toBe(false);
    expect(isMembershipDenyReason("client-secret")).toBe(false);
    expect(isMembershipDenyReason("auth-method")).toBe(false);
  });
});

describe("isReversibleDenyReason", () => {
  test("marks the membership and disabled reasons as reversible, and no revocation", () => {
    expect(isReversibleDenyReason("org-membership")).toBe(true);
    expect(isReversibleDenyReason("org-membership-inactive")).toBe(true);
    expect(isReversibleDenyReason("identity-disabled")).toBe(true);
    expect(isReversibleDenyReason("token")).toBe(false);
    expect(isReversibleDenyReason("identity")).toBe(false);
    expect(isReversibleDenyReason("client-secret")).toBe(false);
    expect(isReversibleDenyReason("auth-method")).toBe(false);
  });
});

describe("readClientCertificateHeader", () => {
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

  test("returns undefined when the header is absent", () => {
    expect(readClientCertificateHeader({})).toBeUndefined();
  });

  test("returns a URL-encoded PEM chain unchanged", () => {
    const urlEncoded = encodeURIComponent(`-----BEGIN CERTIFICATE-----\n${LEAF_BASE64}\n-----END CERTIFICATE-----`);
    expect(readClientCertificateHeader({ [CERT_HEADER]: urlEncoded })).toBe(urlEncoded);
  });

  test("converts an RFC 9440 leaf to PEM", () => {
    const result = readClientCertificateHeader({ [CERT_HEADER]: `:${LEAF_BASE64}:` });

    const pems = splitPemChain(result ?? "");
    expect(pems.map((pem) => derOfPem(pem))).toEqual([Buffer.from(LEAF_BASE64, "base64")]);
  });

  test("appends the RFC 9440 chain header after the leaf when its header key is configured", () => {
    configState.chainHeaderKey = CHAIN_HEADER;

    const result = readClientCertificateHeader({
      [CERT_HEADER]: `:${LEAF_BASE64}:`,
      [CHAIN_HEADER]: `:${INTERMEDIATE_BASE64}:, :${INTERMEDIATE_BASE64}:`
    });

    const pems = splitPemChain(result ?? "");
    expect(pems.map((pem) => derOfPem(pem))).toEqual([
      Buffer.from(LEAF_BASE64, "base64"),
      Buffer.from(INTERMEDIATE_BASE64, "base64"),
      Buffer.from(INTERMEDIATE_BASE64, "base64")
    ]);
  });

  test("reads headers whose configured keys are mixed case", () => {
    configState.leafHeaderKey = "X-Identity-TLS-Cert-Auth-Client-Cert";
    configState.chainHeaderKey = "X-Identity-TLS-Cert-Auth-Client-Cert-Chain";

    const result = readClientCertificateHeader({
      [CERT_HEADER]: `:${LEAF_BASE64}:`,
      [CHAIN_HEADER]: `:${INTERMEDIATE_BASE64}:`
    });

    expect(splitPemChain(result ?? "")).toHaveLength(2);
  });

  test("ignores the chain header when its header key is not configured", () => {
    const result = readClientCertificateHeader({
      [CERT_HEADER]: `:${LEAF_BASE64}:`,
      [CHAIN_HEADER]: `:${INTERMEDIATE_BASE64}:`
    });

    expect(splitPemChain(result ?? "")).toHaveLength(1);
  });

  test("treats an empty chain header as no intermediates", () => {
    configState.chainHeaderKey = CHAIN_HEADER;

    const result = readClientCertificateHeader({ [CERT_HEADER]: `:${LEAF_BASE64}:`, [CHAIN_HEADER]: "" });

    expect(splitPemChain(result ?? "")).toHaveLength(1);
  });

  test.each([
    ["a leaf that is not base64", ":not base64!:", undefined],
    ["an empty leaf", "::", undefined],
    ["a malformed chain item", `:${LEAF_BASE64}:`, `:${INTERMEDIATE_BASE64}:, garbage`]
  ])("returns the leaf header unchanged for %s", (_, leaf, chain) => {
    configState.chainHeaderKey = CHAIN_HEADER;

    const headers = chain === undefined ? { [CERT_HEADER]: leaf } : { [CERT_HEADER]: leaf, [CHAIN_HEADER]: chain };
    expect(readClientCertificateHeader(headers)).toBe(leaf);
  });

  test("an RFC 9440 header satisfies the certificate binding of the same leaf", () => {
    const cnf = {
      [CERTIFICATE_THUMBPRINT_CLAIM]: computeCertificateThumbprint(Buffer.from(LEAF_BASE64, "base64"))
    };
    const clientCertificate = readClientCertificateHeader({ [CERT_HEADER]: `:${LEAF_BASE64}:` });

    expect(() =>
      assertCertificateBinding({ cnf, clientCertificate, messagePrefix: "Failed to authorize" })
    ).not.toThrow();
  });

  test("a malformed RFC 9440 header fails the certificate binding", () => {
    const cnf = {
      [CERTIFICATE_THUMBPRINT_CLAIM]: computeCertificateThumbprint(Buffer.from(LEAF_BASE64, "base64"))
    };
    const clientCertificate = readClientCertificateHeader({ [CERT_HEADER]: ":not base64!:" });

    expect(() => assertCertificateBinding({ cnf, clientCertificate, messagePrefix: "Failed to authorize" })).toThrow(
      UnauthorizedError
    );
  });
});
