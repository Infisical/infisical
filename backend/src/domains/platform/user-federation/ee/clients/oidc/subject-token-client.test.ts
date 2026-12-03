import nodeCrypto from "node:crypto";

import { importPKCS8, SignJWT } from "jose";
import jwt from "jsonwebtoken";

import { TOidcConfigs } from "@app/db/schemas";
import { AuthenticationRefusedError, ExternalSystemError } from "@app/domains/lib/errors";
import { OIDCConfigurationType, OIDCJWTSignatureAlgorithm } from "@app/ee/services/oidc/oidc-config-types";
import { crypto } from "@app/lib/crypto";

import { SubjectTokenClient } from "./subject-token-client";

const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKeyPair = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const ed25519KeyPair = nodeCrypto.generateKeyPairSync("ed25519");

const PUBLIC_KEY_PEM = publicKey.export({ type: "spki", format: "pem" }).toString();
const PRIVATE_KEY_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const OTHER_PRIVATE_KEY_PEM = otherKeyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ED25519_PUBLIC_KEY_PEM = ed25519KeyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
const ED25519_PRIVATE_KEY_PEM = ed25519KeyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const getSigningKey = vi.fn<(kid: string) => Promise<{ getPublicKey: () => string }>>();

vi.mock("jwks-rsa", () => ({
  JwksClient: class {
    getSigningKey = getSigningKey;
  }
}));

const safeGet = vi.fn<(url: string) => Promise<{ data: { jwks_uri?: string; issuer?: string } }>>();
const buildSsrfSafeJwksFetcher = vi.fn<(url: string, options?: { timeoutMs?: number }) => Promise<undefined>>();
vi.mock("@app/lib/validator/safe-request", () => ({
  safeRequest: { get: (url: string) => safeGet(url) },
  buildSsrfSafeJwksFetcher: (url: string, options?: { timeoutMs?: number }) => buildSsrfSafeJwksFetcher(url, options)
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  sanitizeUrlForLog: (url: string) => url
}));

const ISSUER = "https://adfs.example.com/adfs";
const AUDIENCE = "api://internal-mcp";
const SUBJECT = "8f7d1c22-0000-4a7b-9b1e-aaaabbbbcccc";

// One client for the file, as the module builds one for the process. A unique JWKS URI per test keeps its JwksClient
// cache from leaking between cases.
const client = new SubjectTokenClient();
let jwksUriCounter = 0;
const nextJwksUri = () => {
  jwksUriCounter += 1;
  return `https://adfs.example.com/adfs/discovery/keys?case=${jwksUriCounter}`;
};

// Same for the discovery cache: a case that mocks its own document needs its own URL, or it reads the
// previous case's cached one.
let discoveryCaseCounter = 0;
const nextIssuerBase = () => {
  discoveryCaseCounter += 1;
  return `${ISSUER}/case-${discoveryCaseCounter}`;
};
const nextDiscoveryUrl = () => `${nextIssuerBase()}/.well-known/openid-configuration`;

const buildOidcConfig = (overrides: Partial<TOidcConfigs> = {}): TOidcConfigs =>
  ({
    id: "11111111-1111-1111-1111-111111111111",
    orgId: "22222222-2222-2222-2222-222222222222",
    configurationType: OIDCConfigurationType.CUSTOM,
    issuer: ISSUER,
    jwksUri: nextJwksUri(),
    discoveryURL: null,
    authorizationEndpoint: `${ISSUER}/authorize`,
    tokenEndpoint: `${ISSUER}/token`,
    userinfoEndpoint: `${ISSUER}/userinfo`,
    allowedEmailDomains: null,
    isActive: true,
    manageGroupMemberships: false,
    jwtSignatureAlgorithm: OIDCJWTSignatureAlgorithm.RS256,
    ...overrides
  }) as TOidcConfigs;

type TSignOptions = {
  privateKeyPem?: string;
  audience?: string | string[];
  issuer?: string;
  algorithm?: jwt.Algorithm;
  expiresIn?: string | number | null;
  notBefore?: string | number;
  subject?: string | null;
  keyId?: string | null;
  authorizedParty?: string;
};

const signSubjectToken = ({
  privateKeyPem = PRIVATE_KEY_PEM,
  audience = AUDIENCE,
  issuer = ISSUER,
  algorithm = "RS256",
  expiresIn = "10m",
  notBefore,
  subject = SUBJECT,
  keyId = "adfs-key-1",
  authorizedParty
}: TSignOptions = {}) =>
  jwt.sign(
    { ...(subject ? { sub: subject } : {}), ...(authorizedParty ? { azp: authorizedParty } : {}) },
    privateKeyPem,
    {
      algorithm,
      audience,
      issuer,
      ...(expiresIn !== null ? { expiresIn } : {}),
      ...(notBefore !== undefined ? { notBefore } : {}),
      ...(keyId ? { keyid: keyId } : {})
    }
  );

// jsonwebtoken can't sign EdDSA, so those cases mint their tokens with jose.
const signEddsaSubjectToken = async ({
  audience = AUDIENCE,
  issuer = ISSUER
}: { audience?: string; issuer?: string } = {}) => {
  const signingKey = await importPKCS8(ED25519_PRIVATE_KEY_PEM, OIDCJWTSignatureAlgorithm.EDDSA);

  return new SignJWT({ sub: SUBJECT })
    .setProtectedHeader({ alg: OIDCJWTSignatureAlgorithm.EDDSA, kid: "adfs-key-1" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime("10m")
    .sign(signingKey);
};

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

beforeEach(() => {
  vi.clearAllMocks();
  buildSsrfSafeJwksFetcher.mockResolvedValue(undefined);
  getSigningKey.mockResolvedValue({ getPublicKey: () => PUBLIC_KEY_PEM });
});

describe("SubjectTokenClient.resolveTrustAnchor", () => {
  test("uses the stored issuer and JWKS URI for a custom configuration", async () => {
    const oidcConfig = buildOidcConfig();

    await expect(client.resolveTrustAnchor(oidcConfig)).resolves.toEqual({
      issuer: ISSUER,
      jwksUri: oidcConfig.jwksUri,
      algorithm: OIDCJWTSignatureAlgorithm.RS256
    });
  });

  test("rejects a symmetric signature algorithm", async () => {
    const oidcConfig = buildOidcConfig({ jwtSignatureAlgorithm: OIDCJWTSignatureAlgorithm.HS256 });

    await expect(client.resolveTrustAnchor(oidcConfig)).rejects.toThrow(/asymmetric JWT signature algorithm/);
  });

  test("rejects a custom configuration with no issuer", async () => {
    await expect(client.resolveTrustAnchor(buildOidcConfig({ issuer: null }))).rejects.toThrow(
      /missing an issuer or JWKS URI/
    );
  });

  test("rejects a custom configuration with no JWKS URI", async () => {
    await expect(client.resolveTrustAnchor(buildOidcConfig({ jwksUri: null }))).rejects.toThrow(
      /missing an issuer or JWKS URI/
    );
  });

  test("resolves the JWKS URI through discovery when configured that way", async () => {
    const discoveredJwksUri = nextJwksUri();
    safeGet.mockResolvedValue({ data: { jwks_uri: discoveredJwksUri, issuer: ISSUER } });

    const oidcConfig = buildOidcConfig({
      configurationType: OIDCConfigurationType.DISCOVERY_URL,
      discoveryURL: nextDiscoveryUrl(),
      issuer: null,
      jwksUri: null
    });

    await expect(client.resolveTrustAnchor(oidcConfig)).resolves.toEqual({
      issuer: ISSUER,
      jwksUri: discoveredJwksUri,
      algorithm: OIDCJWTSignatureAlgorithm.RS256
    });
    expect(safeGet).toHaveBeenCalledWith(oidcConfig.discoveryURL);
  });

  test("appends the well-known path when the discovery URL is an issuer base", async () => {
    safeGet.mockResolvedValue({ data: { jwks_uri: nextJwksUri(), issuer: ISSUER } });
    const issuerBase = nextIssuerBase();

    await client.resolveTrustAnchor(
      buildOidcConfig({ configurationType: OIDCConfigurationType.DISCOVERY_URL, discoveryURL: `${issuerBase}/` })
    );

    expect(safeGet).toHaveBeenCalledWith(`${issuerBase}/.well-known/openid-configuration`);
  });

  test("prefers the stored issuer over the discovered one", async () => {
    safeGet.mockResolvedValue({ data: { jwks_uri: nextJwksUri(), issuer: "https://attacker.example.com" } });

    const anchor = await client.resolveTrustAnchor(
      buildOidcConfig({
        configurationType: OIDCConfigurationType.DISCOVERY_URL,
        discoveryURL: nextDiscoveryUrl()
      })
    );

    expect(anchor.issuer).toEqual(ISSUER);
  });

  test("reports an unreachable identity provider without leaking the transport error", async () => {
    safeGet.mockRejectedValue(new Error("ECONNREFUSED 10.0.0.5:443"));

    await expect(
      client.resolveTrustAnchor(
        buildOidcConfig({
          configurationType: OIDCConfigurationType.DISCOVERY_URL,
          discoveryURL: nextDiscoveryUrl()
        })
      )
    ).rejects.toThrow(/Could not reach your organization's identity provider/);
    await expect(
      client.resolveTrustAnchor(
        buildOidcConfig({ configurationType: OIDCConfigurationType.DISCOVERY_URL, discoveryURL: nextDiscoveryUrl() })
      )
    ).rejects.toBeInstanceOf(ExternalSystemError);
  });

  test("rejects a discovery document with no jwks_uri", async () => {
    safeGet.mockResolvedValue({ data: { issuer: ISSUER } });

    await expect(
      client.resolveTrustAnchor(
        buildOidcConfig({
          configurationType: OIDCConfigurationType.DISCOVERY_URL,
          discoveryURL: nextDiscoveryUrl()
        })
      )
    ).rejects.toThrow(/did not publish a 'jwks_uri'/);
  });

  test("rejects a discovery configuration with no discovery URL", async () => {
    await expect(
      client.resolveTrustAnchor(
        buildOidcConfig({ configurationType: OIDCConfigurationType.DISCOVERY_URL, discoveryURL: null })
      )
    ).rejects.toThrow(/no discovery URL/);
  });

  // Middlewares can exchange per request, so this must not be a round trip to the IdP every time.
  test("fetches the discovery document once across repeated resolutions", async () => {
    safeGet.mockResolvedValue({ data: { jwks_uri: nextJwksUri(), issuer: ISSUER } });
    const discoveryURL = nextDiscoveryUrl();
    const build = () => buildOidcConfig({ configurationType: OIDCConfigurationType.DISCOVERY_URL, discoveryURL });

    const [first, second, third] = await Promise.all([
      client.resolveTrustAnchor(build()),
      client.resolveTrustAnchor(build()),
      client.resolveTrustAnchor(build())
    ]);
    await client.resolveTrustAnchor(build());

    // Concurrent cold-entry callers coalesce onto one fetch rather than each opening their own.
    expect(safeGet).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
  });

  // Caching a failure would stretch a provider blip into a full TTL of failures.
  test("retries after a failed discovery fetch instead of caching the failure", async () => {
    const discoveryURL = nextDiscoveryUrl();
    const build = () => buildOidcConfig({ configurationType: OIDCConfigurationType.DISCOVERY_URL, discoveryURL });

    safeGet.mockRejectedValueOnce(new Error("ECONNREFUSED 10.0.0.5:443"));
    await expect(client.resolveTrustAnchor(build())).rejects.toThrow(/Could not reach/);

    const discoveredJwksUri = nextJwksUri();
    safeGet.mockResolvedValue({ data: { jwks_uri: discoveredJwksUri, issuer: ISSUER } });

    await expect(client.resolveTrustAnchor(build())).resolves.toMatchObject({ jwksUri: discoveredJwksUri });
    expect(safeGet).toHaveBeenCalledTimes(2);
  });

  // Only the fetch is cached, so an admin editing the algorithm or issuer doesn't wait out the TTL.
  test("does not cache configuration read from the organization's own record", async () => {
    safeGet.mockResolvedValue({ data: { jwks_uri: nextJwksUri(), issuer: ISSUER } });
    const discoveryURL = nextDiscoveryUrl();

    const before = await client.resolveTrustAnchor(
      buildOidcConfig({ configurationType: OIDCConfigurationType.DISCOVERY_URL, discoveryURL })
    );
    expect(before.algorithm).toEqual(OIDCJWTSignatureAlgorithm.RS256);

    const after = await client.resolveTrustAnchor(
      buildOidcConfig({
        configurationType: OIDCConfigurationType.DISCOVERY_URL,
        discoveryURL,
        jwtSignatureAlgorithm: OIDCJWTSignatureAlgorithm.RS512,
        issuer: "https://adfs.example.com/updated"
      })
    );

    expect(after.algorithm).toEqual(OIDCJWTSignatureAlgorithm.RS512);
    expect(after.issuer).toEqual("https://adfs.example.com/updated");
    expect(safeGet).toHaveBeenCalledTimes(1);
  });
});

describe("SubjectTokenClient.verify", () => {
  const verify = (subjectToken: string, oidcConfig = buildOidcConfig(), expectedAudience = AUDIENCE) =>
    client.verify({ issuerConfig: oidcConfig, subjectToken, expectedAudience });

  test("returns the subject of a valid token", async () => {
    await expect(verify(signSubjectToken())).resolves.toEqual({ subject: SUBJECT, issuer: ISSUER });
  });

  test("accepts a multi-audience token whose authorized party is this application", async () => {
    const token = signSubjectToken({ audience: ["api://other-app", AUDIENCE], authorizedParty: AUDIENCE });

    await expect(verify(token)).resolves.toMatchObject({ subject: SUBJECT });
  });

  // Without this, an audience mapper that adds a shared entry to every client's tokens would make any
  // of them exchangeable here.
  test("rejects a multi-audience token issued to a different application", async () => {
    const token = signSubjectToken({
      audience: ["api://expenses-app", AUDIENCE],
      authorizedParty: "api://expenses-app"
    });

    await expect(verify(token)).rejects.toThrow(/was issued to 'api:\/\/expenses-app'/);
  });

  test("rejects a multi-audience token with no authorized party", async () => {
    const token = signSubjectToken({ audience: ["api://other-app", AUDIENCE] });

    await expect(verify(token)).rejects.toThrow(/addressed to several audiences/);
  });

  // A token whose sole audience is our exchange audience can still have been minted for another client,
  // so 'azp' has to be honoured here too.
  test("rejects a single-audience token that names a different authorized party", async () => {
    const token = signSubjectToken({ audience: AUDIENCE, authorizedParty: "some-client-id" });

    await expect(verify(token)).rejects.toThrow(/was issued to 'some-client-id'/);
  });

  test("accepts a single-audience token whose authorized party is this application", async () => {
    const token = signSubjectToken({ audience: AUDIENCE, authorizedParty: AUDIENCE });

    await expect(verify(token)).resolves.toMatchObject({ subject: SUBJECT });
  });

  // The audience is what stops any token the issuer signed being replayed here.
  test("rejects a token minted for a different application", async () => {
    const token = signSubjectToken({ audience: "api://expenses-app" });

    await expect(verify(token)).rejects.toThrow(/audience does not match/);
  });

  test("rejects a token from a different issuer", async () => {
    const token = signSubjectToken({ issuer: "https://attacker.example.com" });

    await expect(verify(token)).rejects.toThrow(/not issued by your organization's configured OIDC SSO issuer/);
  });

  test("rejects an expired token", async () => {
    const token = signSubjectToken({ expiresIn: -60 });

    await expect(verify(token)).rejects.toThrow(/has expired/);
    await expect(verify(token)).rejects.toBeInstanceOf(AuthenticationRefusedError);
  });

  // 'exp' is optional in RFC 7519, so a token that omits it would otherwise stay exchangeable forever.
  test("rejects a token with no exp claim", async () => {
    const token = signSubjectToken({ expiresIn: null });

    await expect(verify(token)).rejects.toThrow(/no 'exp' claim/);
  });

  test("rejects a token that is not yet valid", async () => {
    const token = signSubjectToken({ notBefore: 600 });

    await expect(verify(token)).rejects.toThrow(/not valid yet/);
  });

  test("rejects a token signed by a key the provider does not publish", async () => {
    const token = signSubjectToken({ privateKeyPem: OTHER_PRIVATE_KEY_PEM });

    await expect(verify(token)).rejects.toThrow(/could not be verified against your organization/);
  });

  // Pinning `algorithms` closes this off before the signature is ever looked at.
  test("rejects an unsigned (alg: none) token", async () => {
    const token = jwt.sign({ sub: SUBJECT, aud: AUDIENCE, iss: ISSUER }, "", {
      algorithm: "none",
      keyid: "adfs-key-1"
    });

    await expect(verify(token)).rejects.toThrow(/not signed with the algorithm/);
  });

  test("rejects a token signed with an algorithm the configuration does not expect", async () => {
    const token = signSubjectToken({ algorithm: "RS512" });

    await expect(verify(token)).rejects.toThrow(/not signed with the algorithm/);
  });

  // EdDSA works for browser SSO login, so it has to work here too. jsonwebtoken can't verify it at all,
  // which is why verification runs through jose.
  test("verifies an EdDSA-signed token for an EdDSA configuration", async () => {
    getSigningKey.mockResolvedValue({ getPublicKey: () => ED25519_PUBLIC_KEY_PEM });
    const token = await signEddsaSubjectToken();

    await expect(
      verify(token, buildOidcConfig({ jwtSignatureAlgorithm: OIDCJWTSignatureAlgorithm.EDDSA }))
    ).resolves.toEqual({ subject: SUBJECT, issuer: ISSUER });
  });

  test("still enforces the audience on an EdDSA-signed token", async () => {
    getSigningKey.mockResolvedValue({ getPublicKey: () => ED25519_PUBLIC_KEY_PEM });
    const token = await signEddsaSubjectToken({ audience: "api://expenses-app" });

    await expect(
      verify(token, buildOidcConfig({ jwtSignatureAlgorithm: OIDCJWTSignatureAlgorithm.EDDSA }))
    ).rejects.toThrow(/audience does not match/);
  });

  // An RSA key can't carry EdDSA. That's the provider's config disagreeing with itself, not a bad
  // token, so it must not come out as a 500.
  test("reports a signing key that cannot carry the configured algorithm", async () => {
    const token = await signEddsaSubjectToken();

    await expect(
      verify(token, buildOidcConfig({ jwtSignatureAlgorithm: OIDCJWTSignatureAlgorithm.EDDSA }))
    ).rejects.toThrow(/cannot be used with the JWT signature algorithm/);
  });

  test("rejects a token with no kid header", async () => {
    const token = signSubjectToken({ keyId: null });

    await expect(verify(token)).rejects.toThrow(/no 'kid' header/);
  });

  test("rejects a token whose kid the provider does not publish", async () => {
    const notFound = new Error("key not found");
    notFound.name = "SigningKeyNotFoundError";
    getSigningKey.mockRejectedValue(notFound);

    await expect(verify(signSubjectToken())).rejects.toThrow(/does not publish/);
  });

  test("reports a JWKS fetch failure without leaking the transport error", async () => {
    getSigningKey.mockRejectedValue(new Error("connect ETIMEDOUT 10.0.0.5:443"));

    await expect(verify(signSubjectToken())).rejects.toThrow(/Could not load signing keys/);
  });

  test("rejects a token with no sub claim", async () => {
    const token = signSubjectToken({ subject: null });

    await expect(verify(token)).rejects.toThrow(/no 'sub' claim/);
  });

  test("rejects a malformed token without echoing the parser error", async () => {
    await expect(verify("not-a-jwt")).rejects.toThrow(/not a well-formed JWT/);
  });

  test("fetches the JWKS through the SSRF-safe fetcher", async () => {
    const oidcConfig = buildOidcConfig();

    await verify(signSubjectToken(), oidcConfig);

    expect(buildSsrfSafeJwksFetcher).toHaveBeenCalledWith(oidcConfig.jwksUri, { timeoutMs: 10_000 });
  });

  test("rejects a JWKS URI that resolves to a private address", async () => {
    buildSsrfSafeJwksFetcher.mockRejectedValue(new Error("Local IPs not allowed as URL"));

    await expect(verify(signSubjectToken())).rejects.toThrow(/Could not load signing keys/);
  });

  // Same as the discovery document: building the pinned agent must not be per-exchange work.
  test("builds the JWKS client once across repeated verifications", async () => {
    const oidcConfig = buildOidcConfig();
    const token = signSubjectToken();

    await Promise.all([verify(token, oidcConfig), verify(token, oidcConfig), verify(token, oidcConfig)]);
    await verify(token, oidcConfig);

    expect(buildSsrfSafeJwksFetcher).toHaveBeenCalledTimes(1);
  });

  test("retries after a failed JWKS client build instead of caching the failure", async () => {
    const oidcConfig = buildOidcConfig();
    const token = signSubjectToken();

    buildSsrfSafeJwksFetcher.mockRejectedValueOnce(new Error("Local IPs not allowed as URL"));
    await expect(verify(token, oidcConfig)).rejects.toThrow(/Could not load signing keys/);

    await expect(verify(token, oidcConfig)).resolves.toMatchObject({ subject: SUBJECT });
    expect(buildSsrfSafeJwksFetcher).toHaveBeenCalledTimes(2);
  });
});
