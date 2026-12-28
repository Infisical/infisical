import { describe, expect, test } from "vitest";

import { AccessTokenPolicy } from "./access-token-policy";
import { JwtAuth, JwtConfigurationType, TJwtAuthSettings, TJwtTokenClaims } from "./jwt-auth";

const policy = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const create = (settings: Partial<TJwtAuthSettings>) =>
  JwtAuth.create({
    identityId: "identity-1",
    policy,
    configurationType: JwtConfigurationType.STATIC,
    jwksUrl: "",
    encryptedJwksCaCert: Buffer.from(""),
    encryptedPublicKeys: Buffer.from(""),
    boundIssuer: "",
    boundAudiences: "",
    boundClaims: {},
    boundSubject: "",
    ...settings
  });

// Verified payloads are raw JSON, so arrays and other shapes reach the model despite the annotation.
const claims = (payload: Record<string, unknown>) => payload as TJwtTokenClaims;

describe("JwtAuth.findClaimsRefusal", () => {
  test("accepts a Kubernetes ServiceAccount token whose aud is an array", () => {
    const jwtAuth = create({ boundAudiences: "infisical" });
    expect(jwtAuth.findClaimsRefusal(claims({ aud: ["https://kubernetes.default.svc", "infisical"] }))).toBeNull();
  });

  test("refuses an array aud with no allowed entry", () => {
    const jwtAuth = create({ boundAudiences: "infisical" });
    expect(jwtAuth.findClaimsRefusal(claims({ aud: ["api", "vault"] }))).toMatchObject({
      reasonCode: "audience_not_allowed"
    });
  });

  test("refuses an array sub instead of throwing", () => {
    const jwtAuth = create({ boundSubject: "allowed" });
    expect(jwtAuth.findClaimsRefusal(claims({ sub: ["allowed", "other"] }))).toEqual({
      forbidden: true,
      message: "Access denied: subject not allowed"
    });
  });

  test("matches a bound claim against an entry of an array claim", () => {
    const jwtAuth = create({ boundClaims: { groups: "devs" } });
    expect(jwtAuth.findClaimsRefusal(claims({ groups: ["ops", "devs"] }))).toBeNull();
    expect(jwtAuth.findClaimsRefusal(claims({ groups: ["ops"] }))).toMatchObject({ reasonCode: "claim_mismatch" });
  });

  test("treats a false bound claim as a value, not a missing one", () => {
    const jwtAuth = create({ boundClaims: { admin: "false" } });
    expect(jwtAuth.findClaimsRefusal(claims({ admin: false }))).toBeNull();
    expect(create({ boundClaims: { admin: "infisical" } }).findClaimsRefusal(claims({ admin: false }))).toMatchObject({
      reasonCode: "claim_mismatch"
    });
  });

  test("reports an absent bound claim as missing", () => {
    const jwtAuth = create({ boundClaims: { groups: "devs" } });
    expect(jwtAuth.findClaimsRefusal(claims({ sub: "x" }))).toMatchObject({ reasonCode: "missing_claim" });
  });
});
