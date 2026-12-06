import jwt from "jsonwebtoken";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { crypto } from "@app/lib/crypto";
import { CERTIFICATE_THUMBPRINT_CLAIM } from "@app/services/identity-access-token/identity-access-token-types";

import { AccessTokenClaims, TAccessTokenClaimsRecord } from "./access-token-claims";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const MAX_AGE = 7_776_000;
const NOW = 1_700_000_000;
const ENFORCED_AT = new Date("2026-05-04T00:00:00.000Z");
const ENFORCED_AT_SECONDS = Math.floor(ENFORCED_AT.getTime() / 1000);
const SKEW = 300;
const DAY = 86_400;

const claimsOf = (overrides: Partial<TAccessTokenClaimsRecord> = {}) =>
  AccessTokenClaims.restore({
    tokenId: "token-id",
    identityAccessTokenId: "token-id",
    identityId: "identity-id",
    identityName: "identity-name",
    authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
    orgId: "org-id",
    rootOrgId: "root-org-id",
    parentOrgId: "parent-org-id",
    clientSecretId: "",
    numUsesLimit: 0,
    ipRestrictionEnabled: false,
    accessTokenTTL: 3600,
    accessTokenMaxTTL: 7200,
    accessTokenPeriod: 0,
    creationEpoch: NOW,
    identityAuth: {},
    cnf: null,
    issuedAtSeconds: NOW,
    expiresAtSeconds: NOW + 3600,
    ...overrides
  });

const cappedTtl = (input: { requestedTTL: number; maxTTL: number; creationEpoch: number; nowSeconds: number }) =>
  AccessTokenClaims.cappedTtl({ ...input, ceilingSeconds: MAX_AGE });

beforeAll(async () => {
  await crypto.initialize(async () => null);
});

describe("AccessTokenClaims.cappedTtl", () => {
  test("should give the ceiling when neither TTL nor max TTL is set", () => {
    // Setup
    const input = { requestedTTL: 0, maxTTL: 0, creationEpoch: NOW, nowSeconds: NOW };

    // Action
    const ttl = cappedTtl(input);

    // Assert
    expect(ttl).toBe(MAX_AGE);
  });

  test("should hold a requested TTL or max TTL above the ceiling to the ceiling", () => {
    // Setup
    const inputs = [
      { requestedTTL: MAX_AGE + 10_000, maxTTL: 0, creationEpoch: NOW, nowSeconds: NOW },
      { requestedTTL: 0, maxTTL: MAX_AGE + 50_000, creationEpoch: NOW, nowSeconds: NOW }
    ];

    // Action
    const ttls = inputs.map(cappedTtl);

    // Assert
    expect(ttls).toEqual([MAX_AGE, MAX_AGE]);
  });

  test("should give the smaller of the requested TTL and the max TTL at issuance", () => {
    // Setup
    const inputs = [
      { requestedTTL: 600, maxTTL: 3600, creationEpoch: NOW, nowSeconds: NOW },
      { requestedTTL: 3600, maxTTL: 600, creationEpoch: NOW, nowSeconds: NOW }
    ];

    // Action
    const ttls = inputs.map(cappedTtl);

    // Assert
    expect(ttls).toEqual([600, 600]);
  });

  test("should shrink to what is left of the max TTL as the token ages", () => {
    // Setup
    const inputs = [
      // 1h of a 24h budget spent: the requested 5h still fits.
      { requestedTTL: 5 * 3600, maxTTL: DAY, creationEpoch: NOW, nowSeconds: NOW + 3600 },
      // 23h spent: only 1h is left.
      { requestedTTL: 5 * 3600, maxTTL: DAY, creationEpoch: NOW, nowSeconds: NOW + 23 * 3600 },
      // 180d budget with 30d spent: each JWT is still held to the ceiling.
      { requestedTTL: 0, maxTTL: 180 * DAY, creationEpoch: NOW, nowSeconds: NOW + 30 * DAY },
      // No max TTL: no budget to run out.
      { requestedTTL: 600, maxTTL: 0, creationEpoch: NOW, nowSeconds: NOW + 1_000_000 }
    ];

    // Action
    const ttls = inputs.map(cappedTtl);

    // Assert
    expect(ttls).toEqual([5 * 3600, 3600, MAX_AGE, 600]);
  });

  test("should reach 0 when the max TTL is spent and go below it afterwards", () => {
    // Setup
    const atExhaustion = { requestedTTL: 3600, maxTTL: DAY, creationEpoch: NOW, nowSeconds: NOW + DAY };
    const afterExhaustion = { ...atExhaustion, nowSeconds: NOW + DAY + 60 };

    // Action
    const ttls = [cappedTtl(atExhaustion), cappedTtl(afterExhaustion)];

    // Assert
    expect(ttls[0]).toBe(0);
    expect(ttls[1]).toBeLessThan(0);
  });
});

describe("AccessTokenClaims.assertWithinLegacyMaxAge", () => {
  test("should never refuse a JWT that has an exp", () => {
    // Setup
    const nowMs = ENFORCED_AT.getTime() + MAX_AGE * 1000 + 1;

    // Action
    const check = () =>
      AccessTokenClaims.assertWithinLegacyMaxAge({ exp: NOW, enforcedAt: ENFORCED_AT, maxAgeSeconds: MAX_AGE, nowMs });

    // Assert
    expect(check).not.toThrow();
  });

  test("should accept a JWT without exp until the enforcement date plus the max age", () => {
    // Setup
    const nowMs = ENFORCED_AT.getTime() + MAX_AGE * 1000;

    // Action
    const check = () =>
      AccessTokenClaims.assertWithinLegacyMaxAge({ enforcedAt: ENFORCED_AT, maxAgeSeconds: MAX_AGE, nowMs });

    // Assert
    expect(check).not.toThrow();
  });

  test("should refuse a JWT without exp after the enforcement date plus the max age", () => {
    // Setup
    const nowMs = ENFORCED_AT.getTime() + MAX_AGE * 1000 + 1;

    // Action
    const check = () =>
      AccessTokenClaims.assertWithinLegacyMaxAge({ enforcedAt: ENFORCED_AT, maxAgeSeconds: MAX_AGE, nowMs });

    // Assert
    expect(check).toThrow(AuthenticationRefusedError);
    expect(check).toThrow("Identity access token exceeded max age, please re-authenticate");
  });
});

describe("AccessTokenClaims.usesCounterTtl", () => {
  test("should outlive the JWT by the skew so a request in flight still finds its counter", () => {
    // Setup
    const jwtTtl = 3600;

    // Action
    const ttl = AccessTokenClaims.usesCounterTtl(jwtTtl);

    // Assert
    expect(ttl).toBe(3600 + SKEW);
  });
});

describe("AccessTokenClaims.reseededUsesCounterTtl", () => {
  const reseeded = (overrides: Partial<TAccessTokenClaimsRecord>, nowSeconds = NOW) =>
    claimsOf(overrides).reseededUsesCounterTtl({ legacyEnforcedAt: ENFORCED_AT, ceilingSeconds: MAX_AGE, nowSeconds });

  test("should last until the max TTL runs out when a renewed JWT can outlive the presented one", () => {
    // Setup
    const overrides = { expiresAtSeconds: NOW + 600, accessTokenMaxTTL: 7200, creationEpoch: NOW - 1800 };

    // Action
    const ttl = reseeded(overrides);

    // Assert
    expect(ttl).toBe(5400 + SKEW);
  });

  test("should fall back to the ceiling for a token with no max TTL and never exceed it", () => {
    // Setup
    const noMaxTtl = { expiresAtSeconds: NOW + 3600, accessTokenMaxTTL: 0 };
    const largeMaxTtl = { expiresAtSeconds: NOW + 3600, accessTokenMaxTTL: MAX_AGE * 2 };

    // Action
    const ttls = [reseeded(noMaxTtl), reseeded(largeMaxTtl)];

    // Assert
    expect(ttls).toEqual([MAX_AGE + SKEW, MAX_AGE + SKEW]);
  });

  test("should cover the presented JWT once the max TTL is spent", () => {
    // Setup
    const overrides = { expiresAtSeconds: NOW + 60, accessTokenMaxTTL: 600, creationEpoch: NOW - 900 };

    // Action
    const ttl = reseeded(overrides);

    // Assert
    expect(ttl).toBe(60 + SKEW);
  });

  test("should stay positive when every JWT of the token is past its deadline", () => {
    // Setup
    const overrides = { expiresAtSeconds: NOW, accessTokenMaxTTL: 600, creationEpoch: NOW - 900 };

    // Action
    const ttl = reseeded(overrides);

    // Assert
    expect(ttl).toBe(1 + SKEW);
  });

  test("should cover the legacy window for a JWT with no exp, even after its max TTL is spent", () => {
    // Setup
    const thirtyDays = 30 * DAY;
    const overrides = {
      expiresAtSeconds: null,
      accessTokenMaxTTL: 7200,
      creationEpoch: ENFORCED_AT_SECONDS - 365 * DAY
    };

    // Action
    const ttl = reseeded(overrides, ENFORCED_AT_SECONDS + thirtyDays);

    // Assert
    expect(ttl).toBe(MAX_AGE - thirtyDays + SKEW);
  });
});

describe("AccessTokenClaims.assertNotExpired", () => {
  test("should throw the jwt.verify expiry error from the exp second onward", () => {
    // Setup
    const claims = claimsOf({ expiresAtSeconds: NOW });

    // Action
    const atExp = () => claims.assertNotExpired(NOW);
    const beforeExp = () => claims.assertNotExpired(NOW - 1);

    // Assert
    expect(atExp).toThrow(jwt.TokenExpiredError);
    expect(atExp).toThrow("jwt expired");
    expect(beforeExp).not.toThrow();
  });

  test("should pass a legacy JWT with no exp", () => {
    // Setup
    const claims = claimsOf({ expiresAtSeconds: null });

    // Action
    const check = () => claims.assertNotExpired(NOW);

    // Assert
    expect(check).not.toThrow();
  });
});

describe("AccessTokenClaims.revocationMarkerExpiry", () => {
  const expiry = (overrides: Partial<TAccessTokenClaimsRecord>) =>
    claimsOf(overrides).revocationMarkerExpiry({ ceilingSeconds: MAX_AGE, nowSeconds: NOW });

  test("should end one issuance TTL and the skew after exp for a short TTL and a large max TTL", () => {
    // Setup
    const twoHours = 7200;
    const overrides = { expiresAtSeconds: NOW + twoHours, accessTokenTTL: twoHours, accessTokenMaxTTL: 30 * DAY };

    // Action
    const expiresAt = expiry(overrides);

    // Assert
    expect(expiresAt).toEqual(new Date((NOW + twoHours + twoHours + SKEW) * 1000));
  });

  test("should clamp to the creation time plus the max TTL, plus the skew", () => {
    // Setup
    const overrides = { expiresAtSeconds: NOW + 3600, accessTokenTTL: MAX_AGE, accessTokenMaxTTL: 3660 };

    // Action
    const expiresAt = expiry(overrides);

    // Assert
    expect(expiresAt).toEqual(new Date((NOW + 3660 + SKEW) * 1000));
  });

  test("should keep the full ceiling for a token with no TTL and no max TTL", () => {
    // Setup
    const overrides = { expiresAtSeconds: NOW + MAX_AGE, accessTokenTTL: 0, accessTokenMaxTTL: 0 };

    // Action
    const expiresAt = expiry(overrides);

    // Assert
    expect(expiresAt).toEqual(new Date((NOW + MAX_AGE + SKEW) * 1000));
  });

  test("should fall back to the legacy bound, without the skew, when the JWT has no exp", () => {
    // Setup
    const overrides = { expiresAtSeconds: null, accessTokenTTL: 3600, accessTokenMaxTTL: 7200 };

    // Action
    const expiresAt = expiry(overrides);

    // Assert
    expect(expiresAt).toEqual(new Date((NOW + 7200) * 1000));
  });
});

describe("AccessTokenClaims.certificateConfirmation", () => {
  test("should carry the base64url SHA-256 of the certificate DER", () => {
    // Setup
    const der = Buffer.from("certificate-der");

    // Action
    const confirmation = AccessTokenClaims.certificateConfirmation(der);

    // Assert
    const thumbprint = confirmation[CERTIFICATE_THUMBPRINT_CLAIM];
    expect(thumbprint).toBe(crypto.nativeCrypto.createHash("sha256").update(der).digest("base64url"));
    ["+", "/", "="].forEach((char) => expect(thumbprint).not.toContain(char));
  });
});

describe("AccessTokenClaims.toJwtPayload", () => {
  test("should sign an empty identityAuth for claims that carried none", () => {
    // Setup
    const claims = claimsOf({ identityAuth: undefined });

    // Action
    const payload = claims.toJwtPayload();

    // Assert
    expect(payload.identityAuth).toEqual({});
  });

  test("should leave out an unlimited uses limit and a missing binding", () => {
    // Setup
    const unlimited = claimsOf();
    const limitedAndBound = claimsOf({ numUsesLimit: 3, cnf: { [CERTIFICATE_THUMBPRINT_CLAIM]: "thumbprint" } });

    // Action
    const payloads = [unlimited.toJwtPayload(), limitedAndBound.toJwtPayload()];

    // Assert
    expect(payloads[0]).not.toHaveProperty("numUsesLimit");
    expect(payloads[0]).not.toHaveProperty("cnf");
    expect(payloads[1]).toMatchObject({ numUsesLimit: 3, cnf: { [CERTIFICATE_THUMBPRINT_CLAIM]: "thumbprint" } });
  });
});
