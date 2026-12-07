import { createLocalJWKSet, exportJWK, generateKeyPair, JWK, jwtVerify, SignJWT } from "jose";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AccessTokenPolicy } from "./access-token-policy";
import { parseSpiffeBundleJwtAuthorities, SpiffeAuth, SpiffeTrustBundleProfile } from "./spiffe-auth";

const POLICY = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const remoteAuth = (cache: { encryptedCachedBundleJwks?: Buffer | null; cachedBundleLastRefreshedAt?: Date | null }) =>
  SpiffeAuth.create({
    identityId: "identity-1",
    policy: POLICY,
    trustDomain: "example.org",
    allowedSpiffeIds: "spiffe://example.org/ns/*/sa/api, spiffe://example.org/batch",
    allowedAudiences: "infisical",
    configurationType: SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE,
    bundleEndpointUrl: "https://spire.example.org/bundle",
    bundleRefreshHintSeconds: 300,
    ...cache
  });

describe("parseSpiffeBundleJwtAuthorities", () => {
  let jwtSigningKey: JWK;
  let signedJwtSvid: string;

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    jwtSigningKey = { ...(await exportJWK(publicKey)), kid: "jwt-authority-1" };
    signedJwtSvid = await new SignJWT({ sub: "spiffe://example.org/workload" })
      .setProtectedHeader({ alg: "ES256", kid: "jwt-authority-1" })
      .setAudience("infisical")
      .setExpirationTime("5m")
      .sign(privateKey);
  });

  const spireBundle = () =>
    JSON.stringify({
      keys: [
        { use: "x509-svid", kty: "EC", crv: "P-256", x: jwtSigningKey.x, y: jwtSigningKey.y, x5c: ["MIIB"] },
        { ...jwtSigningKey, use: "jwt-svid" }
      ],
      spiffe_sequence: 1,
      spiffe_refresh_hint: 300
    });

  test("should verify a JWT-SVID against the native SPIFFE bundle format", async () => {
    // Setup
    const bundle = spireBundle();

    // Action
    const jwks = parseSpiffeBundleJwtAuthorities(bundle);

    // Assert
    expect(jwks).toEqual({ keys: [{ ...jwtSigningKey, use: "sig" }] });
    const { payload } = await jwtVerify(signedJwtSvid, createLocalJWKSet(jwks), { audience: "infisical" });
    expect(payload.sub).toBe("spiffe://example.org/workload");
  });

  test.each([
    ["use: sig", { use: "sig" }],
    ["no use", {}]
  ])("should keep keys from a plain RFC 7517 JWKS (%s)", async (_, extra) => {
    // Setup
    const bundle = JSON.stringify({ keys: [{ ...jwtSigningKey, ...extra }] });

    // Action
    const jwks = parseSpiffeBundleJwtAuthorities(bundle);

    // Assert
    await expect(jwtVerify(signedJwtSvid, createLocalJWKSet(jwks), { audience: "infisical" })).resolves.toBeDefined();
  });

  test("should drop keys for other SVID types", () => {
    // Setup
    const bundle = JSON.stringify({
      keys: [
        { ...jwtSigningKey, use: "wit-svid", kid: "wit" },
        { ...jwtSigningKey, use: "jwt-svid" }
      ]
    });

    // Action
    const jwks = parseSpiffeBundleJwtAuthorities(bundle);

    // Assert
    expect(jwks.keys.map((key) => key.kid)).toEqual(["jwt-authority-1"]);
  });

  test.each([
    ["invalid JSON", "{not json"],
    ["no keys array", JSON.stringify({ spiffe_sequence: 1 })],
    ["null", "null"],
    ["only X.509 authorities", JSON.stringify({ keys: [{ use: "x509-svid", kty: "EC", x5c: ["MIIB"] }] })]
  ])("should refuse a bundle with %s", (_, bundle) => {
    // Setup
    const parse = () => parseSpiffeBundleJwtAuthorities(bundle);

    // Action
    // Assert
    expect(parse).toThrow(RuleViolationError);
  });
});

describe("SpiffeAuth.allowsSvid", () => {
  test.each([
    ["an allowed SPIFFE ID", "spiffe://example.org/ns/prod/sa/api", true],
    ["the second allowed pattern", "spiffe://example.org/batch", true],
    ["another trust domain", "spiffe://other.org/ns/prod/sa/api", false],
    ["an ID no pattern matches", "spiffe://example.org/ns/prod/sa/web", false],
    ["a subject that is not a SPIFFE ID", "workload", false],
    ["no subject", undefined, false]
  ])("should judge %s", (_, sub, expected) => {
    // Setup
    const spiffeAuth = remoteAuth({});

    // Action
    const allowed = spiffeAuth.allowsSvid({ sub });

    // Assert
    expect(allowed).toBe(expected);
  });
});

describe("SpiffeAuth.isCachedBundleFresh", () => {
  test("should hold a cached bundle younger than the refresh hint and drop an older or missing one", () => {
    // Setup
    const now = new Date("2026-06-01T00:10:00Z");
    const fresh = remoteAuth({
      encryptedCachedBundleJwks: Buffer.from("bundle"),
      cachedBundleLastRefreshedAt: new Date("2026-06-01T00:06:00Z")
    });
    const stale = remoteAuth({
      encryptedCachedBundleJwks: Buffer.from("bundle"),
      cachedBundleLastRefreshedAt: new Date("2026-06-01T00:04:00Z")
    });
    const missing = remoteAuth({ cachedBundleLastRefreshedAt: new Date("2026-06-01T00:09:00Z") });

    // Action
    const verdicts = [fresh, stale, missing].map((spiffeAuth) => spiffeAuth.isCachedBundleFresh(now));

    // Assert
    expect(verdicts).toEqual([true, false, false]);
  });
});
