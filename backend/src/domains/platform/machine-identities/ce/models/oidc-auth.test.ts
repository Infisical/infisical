import { describe, expect, test } from "vitest";

import { AccessTokenPolicy } from "./access-token-policy";
import { OidcAuth, TOidcAuthSettings, TOidcTokenClaims } from "./oidc-auth";

const policy = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const create = (settings: Partial<TOidcAuthSettings>) =>
  OidcAuth.create({
    identityId: "identity-1",
    policy,
    oidcDiscoveryUrl: "https://issuer.example.com",
    boundIssuer: "https://issuer.example.com",
    boundAudiences: "",
    boundClaims: {},
    ...settings
  });

// Verified payloads are raw JSON, so arrays and other shapes reach the model despite the annotation.
const claims = (payload: Record<string, unknown>) => payload as TOidcTokenClaims;

describe("OidcAuth.findClaimsRefusal", () => {
  test("accepts an array aud with an allowed entry", () => {
    const oidcAuth = create({ boundAudiences: "infisical" });
    expect(oidcAuth.findClaimsRefusal(claims({ aud: ["api", "infisical"] }))).toBeNull();
  });

  test("refuses a missing sub instead of throwing", () => {
    const oidcAuth = create({ boundSubject: "repo:org/*" });
    expect(oidcAuth.findClaimsRefusal(claims({}))).toEqual({
      forbidden: true,
      message: "Access denied: OIDC subject not allowed."
    });
  });

  test("refuses a boolean aud", () => {
    const oidcAuth = create({ boundAudiences: "infisical" });
    expect(oidcAuth.findClaimsRefusal(claims({ aud: false }))).toMatchObject({ reasonCode: "audience_not_allowed" });
  });

  test("matches a nested array claim such as Keycloak roles", () => {
    const oidcAuth = create({ boundClaims: { "resource_access.infisical.roles": "admin" } });
    expect(
      oidcAuth.findClaimsRefusal(claims({ resource_access: { infisical: { roles: ["viewer", "admin"] } } }))
    ).toBeNull();
  });
});
