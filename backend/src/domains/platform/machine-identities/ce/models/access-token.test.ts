import { randomUUID } from "node:crypto";

import { IdentityAuthMethod } from "@app/db/schemas";

import { AccessToken } from "./access-token";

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
