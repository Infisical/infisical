import { exportJWK, generateKeyPair, JWK, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { SpiffeAuth, SpiffeTrustBundleProfile, TSpiffeAuthSettings } from "../../models/spiffe-auth";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { FakeOutboundUrlGuard, FakeSpiffeBundleClient } from "../../testing/fake-outbound-clients";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { SpiffeAuthService } from "./service";

vi.mock("@app/lib/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/logger")>()),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const ENDPOINT_URL = "https://spire.example.org/bundle";
const SPIFFE_ID = "spiffe://example.org/ns/prod/sa/api";

type TSigner = { jwk: JWK; sign: (claims: Record<string, unknown>, audience?: string) => Promise<string> };

const newSigner = async (kid: string): Promise<TSigner> => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  return {
    jwk: { ...(await exportJWK(publicKey)), kid, use: "jwt-svid" },
    sign: (claims, audience = "infisical") =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "ES256", kid })
        .setAudience(audience)
        .setExpirationTime("5m")
        .sign(privateKey)
  };
};

let signer: TSigner;
let rotatedSigner: TSigner;

const bundleOf = (...signers: TSigner[]) => JSON.stringify({ keys: signers.map((entry) => entry.jwk) });

const ATTACH = {
  trustDomain: "example.org",
  allowedSpiffeIds: "spiffe://example.org/ns/*/sa/api",
  allowedAudiences: "infisical",
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }]
};

type TAttached = Partial<TSpiffeAuthSettings> & { staticBundle?: string; cachedBundle?: string };

const build = async ({ attached }: { attached?: TAttached } = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const kms = new FakeKmsCore();
  const bundleClient = new FakeSpiffeBundleClient();
  bundleClient.bundle = bundleOf(signer);
  const urlGuard = new FakeOutboundUrlGuard();
  const kidMissCache = { claimRefresh: vi.fn().mockResolvedValue(true) };
  const service = new SpiffeAuthService({
    spiffeAuthStore: admin.stores.spiffeAuthStore,
    spiffeBundleClient: bundleClient,
    spiffeKidMissCache: kidMissCache,
    outboundUrlGuard: urlGuard,
    kmsDataKeyService: kms.kmsDataKeyService,
    identityLoginService: loginService,
    authMethodAdminService: admin
  });

  const identity = Identity.create({ name: "spiffe-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  let spiffeAuth: SpiffeAuth | undefined;
  if (attached) {
    const { staticBundle, cachedBundle, ...settings } = attached;
    const { encryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: ORG_ID
    });
    const encrypt = (value: string) => encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
    spiffeAuth = await admin.stores.spiffeAuthStore.insert(
      SpiffeAuth.create({
        identityId: identity.id,
        policy: AccessTokenPolicy.create({ ...ATTACH, accessTokenPeriod: 0, accessTokenTrustedIps: [] }),
        trustDomain: ATTACH.trustDomain,
        allowedSpiffeIds: ATTACH.allowedSpiffeIds,
        allowedAudiences: ATTACH.allowedAudiences,
        configurationType: staticBundle ? SpiffeTrustBundleProfile.STATIC : SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE,
        encryptedCaBundleJwks: staticBundle ? encrypt(staticBundle) : null,
        bundleEndpointUrl: staticBundle ? null : ENDPOINT_URL,
        encryptedBundleEndpointCaCert: staticBundle ? null : encrypt("endpoint-ca"),
        encryptedCachedBundleJwks: cachedBundle ? encrypt(cachedBundle) : null,
        cachedBundleLastRefreshedAt: cachedBundle ? new Date() : null,
        bundleRefreshHintSeconds: 300,
        ...settings
      })
    );
  }
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: attached ? [IdentityAuthMethod.SPIFFE_AUTH] : [] });
  return { service, admin, bundleClient, urlGuard, kidMissCache, identity, spiffeAuth };
};

const refusalOf = (identity: Identity, message: string, reasonCode: string) => ({
  name: "AuthenticationRefusedError",
  message,
  details: { reasonCode, identityId: identity.id, orgId: ORG_ID, identityName: "spiffe-identity" }
});

beforeAll(async () => {
  await crypto.initialize(async () => null);
  signer = await newSigner("authority-1");
  rotatedSigner = await newSigner("authority-2");
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SpiffeAuthService.login", () => {
  test("should log in with a JWT-SVID signed by a key in the static bundle", async () => {
    // Setup
    const { service, admin, bundleClient, identity } = await build({ attached: { staticBundle: bundleOf(signer) } });

    // Action
    const result = await service.login({
      identityId: identity.id,
      jwt: await signer.sign({ sub: SPIFFE_ID }),
      client: {}
    });

    // Assert
    expect(result.spiffeAuth.identityId).toBe(identity.id);
    expect(admin.accessTokenService.issued).toHaveLength(1);
    expect(bundleClient.fetched).toEqual([]);
  });

  test("should fetch and cache a remote bundle once, then verify from the cache", async () => {
    // Setup
    const { service, admin, bundleClient, urlGuard, identity } = await build({ attached: {} });
    const jwt = await signer.sign({ sub: SPIFFE_ID });

    // Action
    await service.login({ identityId: identity.id, jwt, client: {} });
    await service.login({ identityId: identity.id, jwt, client: {} });

    // Assert
    expect(bundleClient.fetched).toEqual([{ endpointUrl: ENDPOINT_URL, caCert: "endpoint-ca" }]);
    expect(urlGuard.checked).toEqual([ENDPOINT_URL]);
    expect((await admin.stores.spiffeAuthStore.findByIdentityId(identity.id))?.encryptedCachedBundleJwks).toBeTruthy();
  });

  test("should refetch a cached bundle once when the SVID's key is missing from it", async () => {
    // Setup
    const { service, bundleClient, kidMissCache, identity, spiffeAuth } = await build({
      attached: { cachedBundle: bundleOf(signer) }
    });
    bundleClient.bundle = bundleOf(signer, rotatedSigner);

    // Action
    const result = await service.login({
      identityId: identity.id,
      jwt: await rotatedSigner.sign({ sub: SPIFFE_ID }),
      client: {}
    });

    // Assert
    expect(result.accessToken).toEqual(expect.any(String));
    expect(kidMissCache.claimRefresh).toHaveBeenCalledWith(spiffeAuth?.id);
    expect(bundleClient.fetched).toHaveLength(1);
  });

  test("should refuse a missing key without refetching when another login holds the cooldown", async () => {
    // Setup
    const { service, bundleClient, kidMissCache, identity } = await build({
      attached: { cachedBundle: bundleOf(signer) }
    });
    kidMissCache.claimRefresh.mockResolvedValue(false);

    // Action
    const result = service.login({
      identityId: identity.id,
      jwt: await rotatedSigner.sign({ sub: SPIFFE_ID }),
      client: {}
    });

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "No key in the SPIFFE trust bundle matches the JWT-SVID signing key",
        "jwt_svid_verification_failed"
      )
    );
    expect(bundleClient.fetched).toEqual([]);
  });

  test("should refuse an SVID for another audience or signed by an unknown key", async () => {
    // Setup
    const { service, identity } = await build({ attached: { staticBundle: bundleOf(signer) } });
    const forged = await newSigner("authority-1");

    // Action
    const wrongAudience = service.login({
      identityId: identity.id,
      jwt: await signer.sign({ sub: SPIFFE_ID }, "other"),
      client: {}
    });
    const wrongSignature = service.login({
      identityId: identity.id,
      jwt: await forged.sign({ sub: SPIFFE_ID }),
      client: {}
    });

    // Assert
    await expect(wrongAudience).rejects.toMatchObject(
      refusalOf(identity, "JWT-SVID audience validation failed", "jwt_svid_verification_failed")
    );
    await expect(wrongSignature).rejects.toMatchObject(
      refusalOf(identity, "JWT-SVID signature verification failed", "jwt_svid_verification_failed")
    );
  });

  test("should refuse an SVID whose SPIFFE ID is not allowed", async () => {
    // Setup
    const { service, identity } = await build({ attached: { staticBundle: bundleOf(signer) } });

    // Action
    const result = service.login({
      identityId: identity.id,
      jwt: await signer.sign({ sub: "spiffe://example.org/ns/prod/sa/web" }),
      client: {}
    });

    // Assert
    await expect(result).rejects.toMatchObject(refusalOf(identity, "Access denied", "spiffe_claims_invalid"));
  });

  test("should answer a remote bundle that cannot be fetched as a bad request, echoing why", async () => {
    // Setup
    const { service, bundleClient, identity } = await build({ attached: {} });
    bundleClient.error = new Error("connect ECONNREFUSED");

    // Action
    const result = service.login({ identityId: identity.id, jwt: await signer.sign({ sub: SPIFFE_ID }), client: {} });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to fetch SPIFFE trust bundle from remote endpoint: connect ECONNREFUSED"
    });
  });

  test("should answer an identity without SPIFFE Auth as not found", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.login({ identityId: identity.id, jwt: "jwt", client: {} });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "SPIFFE auth method not found for identity, did you configure SPIFFE auth?"
    });
  });
});

describe("SpiffeAuthService.attach", () => {
  test("should store a static bundle encrypted and answer it decrypted", async () => {
    // Setup
    const { service, admin, identity } = await build();
    const bundle = bundleOf(signer);

    // Action
    const attached = await service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...ATTACH,
      trustBundleDistribution: { profile: SpiffeTrustBundleProfile.STATIC, bundle }
    });

    // Assert
    expect(attached).toMatchObject({
      orgId: ORG_ID,
      bundleRefreshHintSeconds: 300,
      trustBundleDistribution: { profile: SpiffeTrustBundleProfile.STATIC, bundle }
    });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Added, authMethod: "spiffe-auth" });
  });

  test("should check and fetch a remote bundle before storing it", async () => {
    // Setup
    const { service, bundleClient, urlGuard, identity } = await build();

    // Action
    const attached = await service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...ATTACH,
      trustBundleDistribution: {
        profile: SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE,
        endpointUrl: ENDPOINT_URL,
        caCert: "endpoint-ca",
        refreshHintSeconds: 600
      }
    });

    // Assert
    expect(urlGuard.checked).toEqual([ENDPOINT_URL]);
    expect(bundleClient.fetched).toEqual([{ endpointUrl: ENDPOINT_URL, caCert: "endpoint-ca" }]);
    expect(attached.trustBundleDistribution).toEqual({
      profile: SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE,
      endpointUrl: ENDPOINT_URL,
      caCert: "endpoint-ca",
      refreshHintSeconds: 600,
      cachedBundleLastRefreshedAt: null
    });
  });

  test("should refuse a static bundle with no JWT-SVID keys and a remote one that cannot be fetched", async () => {
    // Setup
    const { service, bundleClient, identity } = await build();
    bundleClient.error = new Error("certificate has expired");

    // Action
    const badBundle = service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...ATTACH,
      trustBundleDistribution: { profile: SpiffeTrustBundleProfile.STATIC, bundle: JSON.stringify({ keys: [] }) }
    });
    const unreachable = service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...ATTACH,
      trustBundleDistribution: { profile: SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE, endpointUrl: ENDPOINT_URL }
    });

    // Assert
    await expect(badBundle).rejects.toMatchObject({ name: "RuleViolationError" });
    await expect(unreachable).rejects.toMatchObject({
      name: "RuleViolationError",
      message:
        "Failed to fetch or validate the remote SPIFFE trust bundle. Verify the bundle endpoint URL and CA certificate are correct."
    });
  });

  test("should refuse an identity that already has SPIFFE Auth", async () => {
    // Setup
    const { service, identity } = await build({ attached: { staticBundle: bundleOf(signer) } });

    // Action
    const result = service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...ATTACH,
      trustBundleDistribution: { profile: SpiffeTrustBundleProfile.STATIC, bundle: bundleOf(signer) }
    });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "Failed to add SPIFFE Auth to already configured identity" });
  });
});

describe("SpiffeAuthService.update", () => {
  test("should switch a remote config to a static bundle, clearing the endpoint", async () => {
    // Setup
    const { service, identity } = await build({ attached: {} });
    const bundle = bundleOf(signer);

    // Action
    const updated = await service.update({
      actor: buildActor(),
      identityId: identity.id,
      trustBundleDistribution: { profile: SpiffeTrustBundleProfile.STATIC, bundle }
    });

    // Assert
    expect(updated).toMatchObject({
      bundleEndpointUrl: null,
      encryptedBundleEndpointCaCert: null,
      bundleRefreshHintSeconds: 300,
      trustBundleDistribution: { profile: SpiffeTrustBundleProfile.STATIC, bundle }
    });
  });

  test("should check a new TTL against the stored max TTL", async () => {
    // Setup
    const { service, identity } = await build({ attached: { staticBundle: bundleOf(signer) } });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 9000 });

    // Assert
    await expect(result).rejects.toThrow("Access token TTL cannot be greater than max TTL");
  });

  test("should answer an identity without SPIFFE Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, trustDomain: "example.org" });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "RuleViolationError", message: "Failed to update SPIFFE Auth" });
  });
});

describe("SpiffeAuthService.get", () => {
  test("should answer the remote config with its endpoint CA cert decrypted after checking Read", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: {} });

    // Action
    const found = await service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(found.trustBundleDistribution).toMatchObject({ endpointUrl: ENDPOINT_URL, caCert: "endpoint-ca" });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.Read }]);
  });

  test("should answer an identity without SPIFFE Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "The identity does not have SPIFFE Auth attached" });
  });
});

describe("SpiffeAuthService.revoke", () => {
  test("should delete the config, emit the removal and answer the deleted config", async () => {
    // Setup
    const bundle = bundleOf(signer);
    const { service, admin, identity } = await build({ attached: { staticBundle: bundle } });

    // Action
    const revoked = await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(revoked.trustBundleDistribution).toEqual({ profile: SpiffeTrustBundleProfile.STATIC, bundle });
    expect(await admin.stores.spiffeAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
  });
});

describe("SpiffeAuthService.refreshBundle", () => {
  test("should refetch a remote bundle with the Edit permission and emit no change", async () => {
    // Setup
    const { service, admin, bundleClient, identity } = await build({ attached: { cachedBundle: bundleOf(signer) } });

    // Action
    const refreshed = await service.refreshBundle({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(bundleClient.fetched).toHaveLength(1);
    const distribution = refreshed.trustBundleDistribution;
    expect(distribution.profile).toBe(SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE);
    expect(
      distribution.profile === SpiffeTrustBundleProfile.HTTPS_WEB_BUNDLE && distribution.cachedBundleLastRefreshedAt
    ).toBeInstanceOf(Date);
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.Edit }]);
    expect(admin.emitted).toEqual([]);
  });

  test("should refuse a static config", async () => {
    // Setup
    const { service, identity } = await build({ attached: { staticBundle: bundleOf(signer) } });

    // Action
    const result = service.refreshBundle({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      message: "Bundle refresh is only applicable to identities with remote SPIFFE Auth configuration"
    });
  });
});
