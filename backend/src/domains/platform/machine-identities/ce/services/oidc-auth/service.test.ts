import { generateKeyPairSync } from "node:crypto";

import jwt from "jsonwebtoken";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { StateConflictError } from "@app/domains/lib/errors";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { OidcAuth, TOidcAuthSettings } from "../../models/oidc-auth";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeAuthTemplateLinks } from "../../testing/fake-auth-template-links";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { FakeJwksClient, FakeOidcDiscoveryClient, FakeOutboundUrlGuard } from "../../testing/fake-outbound-clients";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { AuthTemplateMethod } from "../dependencies";
import { OidcAuthService } from "./service";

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

const ISSUER = "https://token.actions.githubusercontent.com";
const DISCOVERY_URL = ISSUER;

const sign = (
  payload: Record<string, unknown>,
  { privateKey = SIGNER.privateKey, kid = "kid-1" as string | null, issuer = ISSUER } = {}
) => jwt.sign(payload, privateKey, { algorithm: "RS256", ...(kid ? { keyid: kid } : {}), issuer });

const ATTACH = {
  oidcDiscoveryUrl: DISCOVERY_URL,
  boundIssuer: ISSUER,
  boundAudiences: "",
  boundClaims: {},
  boundSubject: "",
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }]
};

const build = async ({ attached }: { attached?: Partial<TOidcAuthSettings> & { caCert?: string } } = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const kms = new FakeKmsCore();
  const jwksClient = new FakeJwksClient();
  jwksClient.keys.set("kid-1", SIGNER.publicKey);
  const discoveryClient = new FakeOidcDiscoveryClient();
  const urlGuard = new FakeOutboundUrlGuard();
  const templates = new FakeAuthTemplateLinks();
  const service = new OidcAuthService({
    oidcAuthStore: admin.stores.oidcAuthStore,
    oidcDiscoveryClient: discoveryClient,
    jwksClient,
    outboundUrlGuard: urlGuard,
    authTemplateLinks: templates,
    kmsDataKeyService: kms.kmsDataKeyService,
    identityLoginService: loginService,
    authMethodAdminService: admin
  });

  const identity = Identity.create({ name: "oidc-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  if (attached) {
    const { caCert = "", ...settings } = attached;
    const { encryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: ORG_ID
    });
    await admin.stores.oidcAuthStore.insert(
      OidcAuth.create({
        identityId: identity.id,
        policy: AccessTokenPolicy.create({ ...ATTACH, accessTokenPeriod: 0, accessTokenTrustedIps: [] }),
        templateId: null,
        oidcDiscoveryUrl: DISCOVERY_URL,
        encryptedCaCertificate: encryptor({ plainText: Buffer.from(caCert) }).cipherTextBlob,
        boundIssuer: ISSUER,
        boundAudiences: "",
        boundClaims: {},
        boundSubject: "",
        ...settings
      })
    );
  }
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: attached ? [IdentityAuthMethod.OIDC_AUTH] : [] });
  return { service, admin, kms, jwksClient, discoveryClient, urlGuard, templates, identity };
};

const refusalOf = (identity: Identity, message: string, reasonCode: string) => ({
  name: "AuthenticationRefusedError",
  message,
  details: { reasonCode, identityId: identity.id, orgId: ORG_ID, identityName: "oidc-identity" }
});

const seedTemplate = (templates: FakeAuthTemplateLinks) =>
  templates.seed({
    name: "github",
    authMethod: AuthTemplateMethod.Oidc,
    fields: {
      oidcDiscoveryUrl: "https://template.example.com",
      boundIssuer: "https://template.example.com",
      caCert: "tpl-ca"
    }
  });

beforeAll(async () => {
  await crypto.initialize(async () => null);
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("OidcAuthService.login", () => {
  test("should log in with the provider's key, carry the mapped claims and answer the token's claims", async () => {
    // Setup
    const { service, admin, discoveryClient, jwksClient, identity } = await build({
      attached: { caCert: "ca-pem", claimMetadataMapping: { repo: "repository" } }
    });

    // Action
    const result = await service.login({
      identityId: identity.id,
      jwt: sign({ sub: "svc", repository: "acme/app" }),
      client: {}
    });

    // Assert
    expect(result.oidcTokenData).toMatchObject({ sub: "svc", repository: "acme/app" });
    expect(admin.accessTokenService.issued[0].input.identityAuth).toEqual({ oidc: { claims: { repo: "acme/app" } } });
    expect(discoveryClient.requests).toEqual([{ discoveryUrl: DISCOVERY_URL, caCert: "ca-pem" }]);
    expect(jwksClient.opened).toEqual([{ jwksUri: "https://issuer.example.com/jwks", caCert: "ca-pem" }]);
  });

  test("should refuse when the discovery document cannot be fetched, echoing why", async () => {
    // Setup
    const { service, discoveryClient, identity } = await build({ attached: {} });
    discoveryClient.error = new Error("connect ECONNREFUSED");

    // Action
    const result = service.login({ identityId: identity.id, jwt: sign({}), client: {} });

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        `Access denied: Failed to fetch OIDC discovery document from ${DISCOVERY_URL}. connect ECONNREFUSED`,
        "discovery_document_fetch_failed"
      )
    );
  });

  test("should refuse a discovery document without a jwks_uri", async () => {
    // Setup
    const { service, discoveryClient, identity } = await build({ attached: {} });
    discoveryClient.document = {};

    // Action
    const result = service.login({ identityId: identity.id, jwt: sign({}), client: {} });

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "Access denied: OIDC discovery document does not contain a jwks_uri. The identity provider may be misconfigured.",
        "missing_jwks_uri"
      )
    );
  });

  test("should refuse a kid the provider does not list and echo any other key fetch failure", async () => {
    // Setup
    const missing = await build({ attached: {} });
    const failing = await build({ attached: {} });
    failing.jwksClient.fetchError = new Error("timeout of 10000ms exceeded");

    // Action
    const missingKey = missing.service.login({
      identityId: missing.identity.id,
      jwt: sign({}, { kid: "gone" }),
      client: {}
    });
    const failedFetch = failing.service.login({ identityId: failing.identity.id, jwt: sign({}), client: {} });

    // Assert
    await expect(missingKey).rejects.toMatchObject(
      refusalOf(
        missing.identity,
        "Access denied: Unable to verify JWT signature. The signing key 'gone' was not found in the OIDC provider's JWKS endpoint. This may indicate an invalid token or misconfigured OIDC provider.",
        "signing_key_not_found"
      )
    );
    await expect(failedFetch).rejects.toMatchObject(
      refusalOf(
        failing.identity,
        "Access denied: Failed to retrieve signing key from OIDC provider: timeout of 10000ms exceeded",
        "signing_key_retrieval_failed"
      )
    );
  });

  test("should refuse a token from another issuer", async () => {
    // Setup
    const { service, identity } = await build({ attached: {} });

    // Action
    const result = service.login({ identityId: identity.id, jwt: sign({}, { issuer: "https://evil" }), client: {} });

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(identity, `Access denied: jwt issuer invalid. expected: ${ISSUER}`, "jwt_verification_failed")
    );
  });

  test("should try every key for a token without a kid", async () => {
    // Setup
    const { service, jwksClient, identity } = await build({ attached: {} });
    jwksClient.keys.clear();
    jwksClient.keys.set("a", OTHER_SIGNER.publicKey);
    jwksClient.keys.set("b", SIGNER.publicKey);

    // Action
    const result = await service.login({ identityId: identity.id, jwt: sign({}, { kid: null }), client: {} });

    // Assert
    expect(result.accessToken).toEqual(expect.any(String));
  });

  test("should refuse a token without a kid when no key or too many keys are listed, or none verifies", async () => {
    // Setup
    const none = await build({ attached: {} });
    none.jwksClient.keys.clear();
    const many = await build({ attached: {} });
    many.jwksClient.keys.clear();
    Array.from({ length: 11 }, (_, index) => many.jwksClient.keys.set(`k${index}`, OTHER_SIGNER.publicKey));
    const wrong = await build({ attached: {} });
    wrong.jwksClient.keys.clear();
    wrong.jwksClient.keys.set("a", OTHER_SIGNER.publicKey);

    // Action
    const noKeys = none.service.login({ identityId: none.identity.id, jwt: sign({}, { kid: null }), client: {} });
    const tooMany = many.service.login({ identityId: many.identity.id, jwt: sign({}, { kid: null }), client: {} });
    const unverified = wrong.service.login({
      identityId: wrong.identity.id,
      jwt: sign({}, { kid: null }),
      client: {}
    });

    // Assert
    await expect(noKeys).rejects.toMatchObject(
      refusalOf(
        none.identity,
        "Access denied: No signing keys available from OIDC provider's JWKS endpoint.",
        "no_signing_keys"
      )
    );
    await expect(tooMany).rejects.toMatchObject(
      refusalOf(
        many.identity,
        "Access denied: OIDC provider has 11 signing keys. Tokens must include 'kid' header when provider has more than 10 keys.",
        "too_many_signing_keys"
      )
    );
    await expect(unverified).rejects.toMatchObject(
      refusalOf(
        wrong.identity,
        "Access denied: Unable to verify JWT signature with any available signing key. invalid signature",
        "jwt_verification_failed"
      )
    );
  });

  test("should answer a subject mismatch with a bare 403", async () => {
    // Setup
    const { service, identity } = await build({ attached: { boundSubject: "repo:acme/*" } });

    // Action
    const result = service.login({ identityId: identity.id, jwt: sign({ sub: "repo:other/app" }), client: {} });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "PermissionDeniedError",
      message: "Access denied: OIDC subject not allowed."
    });
  });

  test("should check audiences and claims, and refuse a mapped claim the token lacks", async () => {
    // Setup
    const { service, identity } = await build({
      attached: {
        boundAudiences: "aud-a",
        boundClaims: { team: "platform, ops" },
        claimMetadataMapping: { env: "env" }
      }
    });

    // Action
    const wrongAudience = service.login({ identityId: identity.id, jwt: sign({ aud: ["aud-b"] }), client: {} });
    const noClaim = service.login({ identityId: identity.id, jwt: sign({ aud: "aud-a" }), client: {} });
    const wrongClaim = service.login({ identityId: identity.id, jwt: sign({ aud: "aud-a", team: "x" }), client: {} });
    const noMetadata = service.login({
      identityId: identity.id,
      jwt: sign({ aud: ["aud-a"], team: "ops" }),
      client: {}
    });

    // Assert
    await expect(wrongAudience).rejects.toMatchObject(
      refusalOf(identity, "Access denied: OIDC audience not allowed.", "audience_not_allowed")
    );
    await expect(noClaim).rejects.toMatchObject(
      refusalOf(identity, "Access denied: token has no team field", "missing_claim")
    );
    await expect(wrongClaim).rejects.toMatchObject(
      refusalOf(identity, "Access denied: OIDC claim not allowed.", "claim_not_allowed")
    );
    await expect(noMetadata).rejects.toMatchObject(
      refusalOf(identity, "Access denied: token has no env field", "missing_metadata_claim")
    );
  });
});

describe("OidcAuthService.attach", () => {
  test("should store the custom config with its CA encrypted and emit the change", async () => {
    // Setup
    const { service, admin, urlGuard, identity } = await build();

    // Action
    const attached = await service.attach({ actor: buildActor(), identityId: identity.id, ...ATTACH, caCert: "ca" });

    // Assert
    expect(attached).toMatchObject({ orgId: ORG_ID, caCert: "ca", templateId: null, templateName: undefined });
    expect(urlGuard.checked).toEqual([DISCOVERY_URL]);
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Added, authMethod: "oidc-auth" });
  });

  test("should copy the provider settings from a template and lock it in the write", async () => {
    // Setup
    const { service, templates, identity } = await build();
    const template = seedTemplate(templates);

    // Action
    const attached = await service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...ATTACH,
      oidcDiscoveryUrl: undefined,
      boundIssuer: undefined,
      boundAudiences: undefined,
      templateId: template.id,
      boundSubject: "repo:acme/*"
    });

    // Assert
    expect(attached).toMatchObject({
      templateId: template.id,
      templateName: "github",
      oidcDiscoveryUrl: "https://template.example.com",
      boundIssuer: "https://template.example.com",
      caCert: "tpl-ca"
    });
    expect(templates.locked).toEqual([template.id]);
  });

  test("should refuse a template link without a subject or claim binding", async () => {
    // Setup
    const { service, templates, identity } = await build();
    const template = seedTemplate(templates);

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...ATTACH, templateId: template.id });

    // Assert
    await expect(result).rejects.toThrow(
      "When using an auth template, set a subject or at least one claim binding to restrict which workloads can authenticate as this identity."
    );
  });

  test("should refuse a template edited while the link was being written and store nothing", async () => {
    // Setup
    const { service, admin, templates, identity } = await build();
    const template = seedTemplate(templates);
    templates.onLock = (id) => templates.templates.set(id, { ...template, updatedAt: new Date() });

    // Action
    const result = service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...ATTACH,
      templateId: template.id,
      boundSubject: "svc"
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "StateConflictError",
      message: "Auth template 'github' was modified while this request was in progress. Retry the request."
    });
    expect(await admin.stores.oidcAuthStore.findByIdentityId(identity.id)).toBeNull();
  });

  test("should check the TTLs before the template", async () => {
    // Setup
    const { service, templates, identity } = await build();
    templates.isPlanAllowed = false;

    // Action
    const result = service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...ATTACH,
      templateId: "00000000-0000-4000-8000-000000000000",
      accessTokenTTL: 9000
    });

    // Assert
    await expect(result).rejects.toThrow("Access token TTL cannot be greater than max TTL");
  });

  test("should refuse a custom config without a discovery URL or issuer", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...ATTACH, boundIssuer: undefined });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "OIDC discovery URL and issuer are required when not using an auth template."
    });
  });

  test("should refuse an identity that already has OIDC Auth", async () => {
    // Setup
    const { service, identity } = await build({ attached: {} });

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...ATTACH });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "Failed to add OIDC Auth to already configured identity" });
  });
});

describe("OidcAuthService.update", () => {
  test("should keep the fields left out and answer the CA decrypted", async () => {
    // Setup
    const { service, identity } = await build({ attached: { caCert: "ca", boundAudiences: "aud-a" } });

    // Action
    const updated = await service.update({ actor: buildActor(), identityId: identity.id, boundSubject: "svc" });

    // Assert
    expect(updated).toMatchObject({
      boundSubject: "svc",
      boundAudiences: "aud-a",
      caCert: "ca",
      templateName: undefined
    });
  });

  test("should refuse a token TTL edit when another request saved the config while it was in flight", async () => {
    // Setup
    const { service, admin, kms, identity } = await build({ attached: { boundSubject: "svc" } });
    const store = admin.stores.oidcAuthStore;
    const createCipherPair = kms.kmsDataKeyService.createCipherPairWithDataKey.bind(kms.kmsDataKeyService);
    vi.spyOn(kms.kmsDataKeyService, "createCipherPairWithDataKey").mockImplementationOnce(async (input) => {
      const rotated = (await store.findByIdentityId(identity.id)) as OidcAuth;
      rotated.update({ boundIssuer: "https://rotated.example.com" }, rotated.policy);
      await store.update(rotated);
      return createCipherPair(input);
    });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 60 });

    // Assert
    await expect(result).rejects.toBeInstanceOf(StateConflictError);
    const stored = await store.findByIdentityId(identity.id);
    expect(stored?.boundIssuer).toBe("https://rotated.example.com");
    expect(stored?.policy.accessTokenTTL).not.toBe(60);
  });

  test("should refuse changing a linked identity's provider settings without unlinking", async () => {
    // Setup
    const { service, templates, identity } = await build({ attached: { boundSubject: "svc" } });
    const template = seedTemplate(templates);
    await service.update({ actor: buildActor(), identityId: identity.id, templateId: template.id });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, boundIssuer: "https://other" });

    // Assert
    await expect(result).rejects.toThrow(
      "This identity's OIDC identity provider settings are managed by an auth template. Update the template to change them, or unlink the template by setting templateId to null."
    );
  });

  test("should name the linked template without resolving it again when the link is resent", async () => {
    // Setup
    const { service, templates, identity } = await build({ attached: { boundSubject: "svc" } });
    const template = seedTemplate(templates);
    await service.update({ actor: buildActor(), identityId: identity.id, templateId: template.id });

    // Action
    const updated = await service.update({ actor: buildActor(), identityId: identity.id, templateId: template.id });

    // Assert
    expect(updated.templateName).toBe("github");
    expect(templates.resolved).toHaveLength(1);
  });

  test("should unlink the template on a null templateId", async () => {
    // Setup
    const { service, templates, identity } = await build({ attached: { boundSubject: "svc" } });
    const template = seedTemplate(templates);
    await service.update({ actor: buildActor(), identityId: identity.id, templateId: template.id });

    // Action
    const updated = await service.update({ actor: buildActor(), identityId: identity.id, templateId: null });

    // Assert
    expect(updated).toMatchObject({ templateId: null, templateName: undefined });
  });

  test("should refuse clearing a linked identity's last binding", async () => {
    // Setup
    const { service, templates, identity } = await build({ attached: { boundSubject: "svc" } });
    const template = seedTemplate(templates);
    await service.update({ actor: buildActor(), identityId: identity.id, templateId: template.id });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, boundSubject: "" });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "RuleViolationError" });
  });

  test("should answer an identity without OIDC Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, boundSubject: "svc" });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "RuleViolationError", message: "Failed to update OIDC Auth" });
  });
});

describe("OidcAuthService.get", () => {
  test("should answer the config with the CA decrypted after checking Read", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: { caCert: "ca" } });

    // Action
    const found = await service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(found).toMatchObject({ orgId: ORG_ID, caCert: "ca" });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.Read }]);
  });

  test("should answer an identity without OIDC Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "The identity does not have OIDC Auth attached" });
  });
});

describe("OidcAuthService.revoke", () => {
  test("should delete the config and emit the removal", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: {} });

    // Action
    const revoked = await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(revoked).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(await admin.stores.oidcAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
  });

  test("should refuse an identity without OIDC Auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "The identity does not have OIDC auth" });
  });
});
