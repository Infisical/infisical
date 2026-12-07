import { generateKeyPairSync } from "node:crypto";

import jwt from "jsonwebtoken";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { JwtAuth, JwtConfigurationType } from "../../models/jwt-auth";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { FakeJwksClient, FakeOutboundUrlGuard } from "../../testing/fake-outbound-clients";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { JwtAuthService } from "./service";

vi.mock("@app/lib/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/logger")>()),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const keyPair = () =>
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
const SIGNER = keyPair();
const OTHER_SIGNER = keyPair();

const sign = (payload: Record<string, unknown>, { privateKey = SIGNER.privateKey, kid = "kid-1" } = {}) =>
  jwt.sign(payload, privateKey, { algorithm: "RS256", keyid: kid });

const JWKS_URL = "https://issuer.example.com/.well-known/jwks.json";

const SETTINGS = {
  configurationType: JwtConfigurationType.STATIC,
  jwksUrl: "",
  jwksCaCert: "",
  publicKeys: [SIGNER.publicKey],
  boundIssuer: "",
  boundAudiences: "",
  boundClaims: {},
  boundSubject: "",
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }]
};

type TAttached = Partial<Omit<typeof SETTINGS, "accessTokenTrustedIps">>;

const build = async ({ attached }: { attached?: TAttached } = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const kms = new FakeKmsCore();
  const jwksClient = new FakeJwksClient();
  const urlGuard = new FakeOutboundUrlGuard();
  const service = new JwtAuthService({
    jwtAuthStore: admin.stores.jwtAuthStore,
    jwksClient,
    outboundUrlGuard: urlGuard,
    kmsDataKeyService: kms.kmsDataKeyService,
    identityLoginService: loginService,
    authMethodAdminService: admin
  });

  const identity = Identity.create({ name: "jwt-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  if (attached) {
    const settings = { ...SETTINGS, ...attached };
    const { encryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: ORG_ID
    });
    await admin.stores.jwtAuthStore.insert(
      JwtAuth.create({
        identityId: identity.id,
        policy: AccessTokenPolicy.create({ ...settings, accessTokenPeriod: 0, accessTokenTrustedIps: [] }),
        configurationType: settings.configurationType,
        jwksUrl: settings.jwksUrl,
        encryptedJwksCaCert: encryptor({ plainText: Buffer.from(settings.jwksCaCert) }).cipherTextBlob,
        encryptedPublicKeys: encryptor({ plainText: Buffer.from(settings.publicKeys.join(",")) }).cipherTextBlob,
        boundIssuer: settings.boundIssuer,
        boundAudiences: settings.boundAudiences,
        boundClaims: settings.boundClaims,
        boundSubject: settings.boundSubject
      })
    );
  }
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: attached ? [IdentityAuthMethod.JWT_AUTH] : [] });
  return { service, admin, jwksClient, urlGuard, identity };
};

const refusalOf = (identity: Identity, message: string, reasonCode: string) => ({
  name: "AuthenticationRefusedError",
  message,
  details: { reasonCode, identityId: identity.id, orgId: ORG_ID, identityName: "jwt-identity" }
});

beforeAll(async () => {
  await crypto.initialize(async () => null);
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("JwtAuthService.login", () => {
  test("should log in with a token signed by a configured public key and issue without claims", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: {} });

    // Action
    const result = await service.login({ identityId: identity.id, jwt: sign({ sub: "svc" }), client: {} });

    // Assert
    expect(result.jwtAuth.identityId).toBe(identity.id);
    expect(admin.accessTokenService.issued[0].input).toMatchObject({ authMethod: IdentityAuthMethod.JWT_AUTH });
    expect(admin.accessTokenService.issued[0].input.identityAuth).toBeUndefined();
  });

  test("should try every static key and refuse with each key's error when none verifies", async () => {
    // Setup
    const { service, identity } = await build({ attached: { publicKeys: [OTHER_SIGNER.publicKey] } });

    // Action
    const result = service.login({ identityId: identity.id, jwt: sign({}), client: {} });

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "Access denied: JWT verification failed with all keys. Errors - invalid signature",
        "jwt_verification_failed"
      )
    );
  });

  test("should refuse a value that is not a JWT", async () => {
    // Setup
    const { service, identity } = await build({ attached: {} });

    // Action
    const result = service.login({ identityId: identity.id, jwt: "not-a-jwt", client: {} });

    // Assert
    await expect(result).rejects.toMatchObject(refusalOf(identity, "Invalid JWT", "invalid_jwt"));
  });

  test("should verify against the JWKS key the token names, with the decrypted CA", async () => {
    // Setup
    const { service, jwksClient, identity } = await build({
      attached: {
        configurationType: JwtConfigurationType.JWKS,
        jwksUrl: JWKS_URL,
        jwksCaCert: "ca-pem",
        publicKeys: []
      }
    });
    jwksClient.keys.set("kid-1", SIGNER.publicKey);

    // Action
    const result = await service.login({ identityId: identity.id, jwt: sign({}), client: {} });

    // Assert
    expect(result.accessToken).toEqual(expect.any(String));
    expect(jwksClient.opened).toEqual([{ jwksUri: JWKS_URL, caCert: "ca-pem" }]);
  });

  test("should refuse a kid the JWKS does not hold", async () => {
    // Setup
    const { service, identity } = await build({
      attached: { configurationType: JwtConfigurationType.JWKS, jwksUrl: JWKS_URL, publicKeys: [] }
    });

    // Action
    const result = service.login({ identityId: identity.id, jwt: sign({}, { kid: "gone" }), client: {} });

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "Access denied: Unable to verify JWT signature. The signing key 'gone' was not found in the configured JWKS.",
        "signing_key_not_found"
      )
    );
  });

  test("should hide why the JWKS fetch failed from the caller and log the URL without credentials", async () => {
    // Setup
    const { service, jwksClient, identity } = await build({
      attached: {
        configurationType: JwtConfigurationType.JWKS,
        jwksUrl: "https://user:secret@issuer.example.com/jwks?token=abc",
        publicKeys: []
      }
    });
    jwksClient.fetchError = new Error("socket hang up: internal body");

    // Action
    const result = service.login({ identityId: identity.id, jwt: sign({}), client: {} });

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "Access denied: Failed to retrieve the signing key from the configured JWKS endpoint.",
        "signing_key_retrieval_failed"
      )
    );
    const [logged] = vi.mocked(logger.error).mock.calls[0] as unknown as [{ jwksUrl: string }];
    expect(logged.jwksUrl).not.toContain("secret");
  });

  test("should let the URL pin's refusal through unchanged", async () => {
    // Setup
    const { service, jwksClient, identity } = await build({
      attached: { configurationType: JwtConfigurationType.JWKS, jwksUrl: JWKS_URL, publicKeys: [] }
    });
    const pinError = new Error("Local IPs not allowed as URL");
    jwksClient.openError = pinError;

    // Action
    const result = service.login({ identityId: identity.id, jwt: sign({}), client: {} });

    // Assert
    await expect(result).rejects.toBe(pinError);
  });

  test("should refuse a JWKS token whose signature does not verify", async () => {
    // Setup
    const { service, jwksClient, identity } = await build({
      attached: { configurationType: JwtConfigurationType.JWKS, jwksUrl: JWKS_URL, publicKeys: [] }
    });
    jwksClient.keys.set("kid-1", OTHER_SIGNER.publicKey);

    // Action
    const result = service.login({ identityId: identity.id, jwt: sign({}), client: {} });

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(identity, "Access denied: invalid signature", "jwt_verification_failed")
    );
  });

  test("should answer an issuer or subject mismatch with a bare 403", async () => {
    // Setup
    const { service, identity } = await build({
      attached: { boundIssuer: "https://issuer.example.com", boundSubject: "repo:acme/*" }
    });

    // Action
    const wrongIssuer = service.login({ identityId: identity.id, jwt: sign({ iss: "https://evil" }), client: {} });
    const wrongSubject = service.login({
      identityId: identity.id,
      jwt: sign({ iss: "https://issuer.example.com", sub: "repo:other/app" }),
      client: {}
    });

    // Assert
    await expect(wrongIssuer).rejects.toMatchObject({
      name: "PermissionDeniedError",
      message: "Access denied: issuer mismatch"
    });
    await expect(wrongSubject).rejects.toMatchObject({
      name: "PermissionDeniedError",
      message: "Access denied: subject not allowed"
    });
  });

  test("should match audiences and bound claims against comma separated globs", async () => {
    // Setup
    const { service, identity } = await build({
      attached: {
        boundAudiences: "aud-a, svc-{x,y}",
        boundClaims: { "repository.owner": "acme, initech", ref: "refs/heads/*" }
      }
    });

    // Action
    const result = await service.login({
      identityId: identity.id,
      jwt: sign({ aud: "svc-y", repository: { owner: "initech" }, ref: "refs/heads/main" }),
      client: {}
    });

    // Assert
    expect(result.accessToken).toEqual(expect.any(String));
  });

  test("should refuse a missing or mismatched audience or claim with its reason code", async () => {
    // Setup
    const { service, identity } = await build({
      attached: { boundAudiences: "aud-a", boundClaims: { team: "platform" } }
    });

    // Action
    const noAudience = service.login({ identityId: identity.id, jwt: sign({}), client: {} });
    const wrongAudience = service.login({ identityId: identity.id, jwt: sign({ aud: "aud-b" }), client: {} });
    const noClaim = service.login({ identityId: identity.id, jwt: sign({ aud: "aud-a" }), client: {} });
    const wrongClaim = service.login({ identityId: identity.id, jwt: sign({ aud: "aud-a", team: "ops" }), client: {} });

    // Assert
    await expect(noAudience).rejects.toMatchObject(
      refusalOf(identity, "Access denied: token has no audience field", "missing_audience")
    );
    await expect(wrongAudience).rejects.toMatchObject(
      refusalOf(identity, "Access denied: token audience not allowed", "audience_not_allowed")
    );
    await expect(noClaim).rejects.toMatchObject(
      refusalOf(identity, "Access denied: token has no team field", "missing_claim")
    );
    await expect(wrongClaim).rejects.toMatchObject(
      refusalOf(identity, "Access denied: claim mismatch for field team", "claim_mismatch")
    );
  });

  test("should refuse a token without a subject when one is bound", async () => {
    // Setup
    const { service, identity } = await build({ attached: { boundSubject: "svc" } });

    // Action
    const result = service.login({ identityId: identity.id, jwt: sign({}), client: {} });

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(identity, "Access denied: token has no subject field", "missing_subject")
    );
  });

  test("should answer an identity without JWT Auth as not found", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.login({ identityId: identity.id, jwt: sign({}), client: {} });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "JWT auth method not found for identity, did you configure JWT auth?"
    });
  });
});

describe("JwtAuthService.attach", () => {
  test("should store the keys encrypted, answer them decrypted and emit the change", async () => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const attached = await service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...SETTINGS,
      jwksCaCert: "ca-pem"
    });

    // Assert
    expect(attached).toMatchObject({
      identityId: identity.id,
      orgId: ORG_ID,
      jwksCaCert: "ca-pem",
      publicKeys: [SIGNER.publicKey]
    });
    const stored = await admin.stores.jwtAuthStore.findByIdentityId(identity.id);
    expect(stored?.encryptedPublicKeys.toString()).not.toContain("PUBLIC KEY");
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Added, authMethod: "jwt-auth" });
  });

  test("should check the JWKS URL only in JWKS mode", async () => {
    // Setup
    const jwks = await build();
    const statik = await build();

    // Action
    await jwks.service.attach({
      actor: buildActor(),
      identityId: jwks.identity.id,
      ...SETTINGS,
      configurationType: JwtConfigurationType.JWKS,
      jwksUrl: JWKS_URL
    });
    await statik.service.attach({
      actor: buildActor(),
      identityId: statik.identity.id,
      ...SETTINGS,
      jwksUrl: JWKS_URL
    });

    // Assert
    expect(jwks.urlGuard.checked).toEqual([JWKS_URL]);
    expect(statik.urlGuard.checked).toEqual([]);
  });

  test("should refuse a private JWKS URL and store nothing", async () => {
    // Setup
    const { service, admin, urlGuard, identity } = await build();
    urlGuard.refused.set(JWKS_URL, new Error("Local IPs not allowed as URL"));

    // Action
    const result = service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...SETTINGS,
      configurationType: JwtConfigurationType.JWKS,
      jwksUrl: JWKS_URL
    });

    // Assert
    await expect(result).rejects.toThrow("Local IPs not allowed as URL");
    expect(await admin.stores.jwtAuthStore.findByIdentityId(identity.id)).toBeNull();
  });

  test("should refuse an identity that already has JWT Auth", async () => {
    // Setup
    const { service, identity } = await build({ attached: {} });

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to add JWT Auth to already configured identity"
    });
  });
});

describe("JwtAuthService.update", () => {
  test("should keep the fields left out and answer the keys decrypted", async () => {
    // Setup
    const { service, identity } = await build({ attached: { boundIssuer: "https://issuer.example.com" } });

    // Action
    const updated = await service.update({
      actor: buildActor(),
      identityId: identity.id,
      boundSubject: "svc",
      publicKeys: [OTHER_SIGNER.publicKey, SIGNER.publicKey]
    });

    // Assert
    expect(updated).toMatchObject({
      boundIssuer: "https://issuer.example.com",
      boundSubject: "svc",
      jwksCaCert: "",
      publicKeys: [OTHER_SIGNER.publicKey, SIGNER.publicKey],
      accessTokenTTL: 3600
    });
  });

  test("should fall back to the stored max TTL for a missing TTL", async () => {
    // Setup
    const { service, identity } = await build({ attached: {} });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenMaxTTL: 60 });

    // Assert
    await expect(result).rejects.toThrow("Access token TTL cannot be greater than max TTL");
  });

  test("should check a new JWKS URL", async () => {
    // Setup
    const { service, urlGuard, identity } = await build({ attached: {} });

    // Action
    await service.update({ actor: buildActor(), identityId: identity.id, jwksUrl: JWKS_URL });

    // Assert
    expect(urlGuard.checked).toEqual([JWKS_URL]);
  });

  test("should answer an identity without JWT Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 60 });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "RuleViolationError", message: "Failed to update JWT Auth" });
  });
});

describe("JwtAuthService.get", () => {
  test("should answer the config with the keys decrypted after checking Read", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: { jwksCaCert: "ca-pem" } });

    // Action
    const found = await service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(found).toMatchObject({ orgId: ORG_ID, jwksCaCert: "ca-pem", publicKeys: [SIGNER.publicKey] });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.Read }]);
  });

  test("should answer an identity without JWT Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have JWT Auth attached"
    });
  });
});

describe("JwtAuthService.revoke", () => {
  test("should delete the config and emit the removal", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: {} });

    // Action
    const revoked = await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(revoked).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(await admin.stores.jwtAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.RevokeAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
  });

  test("should refuse an identity without JWT Auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have JWT auth"
    });
  });
});
