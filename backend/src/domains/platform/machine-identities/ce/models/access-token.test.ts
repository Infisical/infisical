import { randomUUID } from "node:crypto";

import { IdentityAuthMethod } from "@app/db/schemas";

import { AccessToken, TAccessTokenRecord } from "./access-token";

const MAX_AGE = 7_776_000;
const NOW = 1_700_000_000;
const SKEW = 300;

const issue = (subOrganizationId: string | null = null) =>
  AccessToken.issue({
    identityId: randomUUID(),
    authMethod: IdentityAuthMethod.TOKEN_AUTH,
    subOrganizationId,
    accessTokenTTL: 60,
    accessTokenMaxTTL: 120,
    accessTokenNumUsesLimit: 0,
    accessTokenPeriod: 0,
    name: "deploy"
  });

describe("AccessToken.issue", () => {
  test("should start unrevoked with no uses", () => {
    // Setup
    const token = issue();

    // Action
    const record = token.toJSON();

    // Assert
    expect(record).toMatchObject({ isAccessTokenRevoked: false, accessTokenNumUses: 0, name: "deploy" });
  });
});

describe("AccessToken.scopeOrgId", () => {
  test("should carry the sub-organization when issued for one, else the identity's org", () => {
    // Setup
    const subOrgId = randomUUID();
    const identityOrgId = randomUUID();

    // Action
    const scopes = [issue(subOrgId).scopeOrgId(identityOrgId), issue().scopeOrgId(identityOrgId)];

    // Assert
    expect(scopes).toEqual([subOrgId, identityOrgId]);
  });
});

describe("AccessToken.revoke", () => {
  test("should mark the token revoked", () => {
    // Setup
    const token = issue();

    // Action
    token.revoke();

    // Assert
    expect(token.isRevoked).toBe(true);
    expect(token.toJSON().isAccessTokenRevoked).toBe(true);
  });
});

describe("AccessToken.singleIssuanceTtlCap", () => {
  test("should give the period or TTL, held to the ceiling, and the ceiling when neither is set", () => {
    // Setup
    const inputs = [
      { requestedTTL: 3600, accessTokenPeriod: 0 },
      { requestedTTL: MAX_AGE + 10_000, accessTokenPeriod: 0 },
      { requestedTTL: 0, accessTokenPeriod: 0 },
      { requestedTTL: 0, accessTokenPeriod: 900 }
    ];

    // Action
    const caps = inputs.map((input) => AccessToken.singleIssuanceTtlCap({ ...input, ceilingSeconds: MAX_AGE }));

    // Assert
    expect(caps).toEqual([3600, MAX_AGE, MAX_AGE, 900]);
  });
});

describe("AccessToken.revocationMarkerExpiry", () => {
  const createdAt = (createdAtSeconds: number, overrides: Partial<TAccessTokenRecord>) =>
    AccessToken.restore({ ...issue().toJSON(), createdAt: new Date(createdAtSeconds * 1000), ...overrides });

  test("should last one issuance from now, plus the skew, for a token with no max TTL", () => {
    // Setup
    const token = createdAt(NOW - 100, { accessTokenTTL: 3600, accessTokenMaxTTL: 0 });

    // Action
    const expiresAt = token.revocationMarkerExpiry({ ceilingSeconds: MAX_AGE, now: new Date(NOW * 1000) });

    // Assert
    expect(expiresAt).toEqual(new Date((NOW + 3600 + SKEW) * 1000));
  });

  test("should clamp to the creation time plus the max TTL when that comes sooner", () => {
    // Setup
    const token = createdAt(NOW - 1000, { accessTokenTTL: MAX_AGE, accessTokenMaxTTL: 2000 });

    // Action
    const expiresAt = token.revocationMarkerExpiry({ ceilingSeconds: MAX_AGE, now: new Date(NOW * 1000) });

    // Assert
    expect(expiresAt).toEqual(new Date((NOW - 1000 + 2000 + SKEW) * 1000));
  });
});
