import { describe, expect, test } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { AccessToken } from "../../models/access-token";
import { AccessTokenPolicy } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { TokenAuth } from "../../models/token-auth";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { TokenAuthService } from "./service";

const SETTINGS = {
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }]
};

const PLAN_REFUSAL =
  "Failed to add IP access range to access token due to plan restriction. Upgrade plan to add IP access range.";

const build = async ({ attached = false, isDisabled = false }: { attached?: boolean; isDisabled?: boolean } = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const licenseService = new FakeLicenseService();
  const service = new TokenAuthService({
    tokenAuthStore: admin.stores.tokenAuthStore,
    accessTokenStore: admin.stores.accessTokenStore,
    identityLoginService: loginService,
    authMethodAdminService: admin,
    accessTokenService: admin.accessTokenService,
    licenseService,
    config: { maxMachineIdentityTokenAgeSeconds: 7_776_000 }
  });

  const identity = Identity.create({ name: "token-identity", orgId: ORG_ID, isDisabled });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  if (attached) {
    await admin.stores.tokenAuthStore.insert(
      TokenAuth.create({
        identityId: identity.id,
        policy: AccessTokenPolicy.create({ ...SETTINGS, accessTokenPeriod: 0, accessTokenTrustedIps: [] })
      })
    );
  }
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: attached ? [IdentityAuthMethod.TOKEN_AUTH] : [] });

  const seedToken = async (authMethod = IdentityAuthMethod.TOKEN_AUTH, name: string | null = "ci") => {
    const token = AccessToken.issue({
      identityId: identity.id,
      authMethod,
      subOrganizationId: null,
      accessTokenTTL: 3600,
      accessTokenMaxTTL: 7200,
      accessTokenNumUsesLimit: 0,
      accessTokenPeriod: 0,
      name
    });
    await admin.stores.accessTokenStore.insert(token);
    return token;
  };

  return { service, admin, loginService, licenseService, identity, seedToken };
};

describe("TokenAuthService.attach", () => {
  test("should store the config, emit the change and check EditAuth", async () => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const attached = await service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    expect(attached).toMatchObject({ identityId: identity.id, orgId: ORG_ID, accessTokenTTL: 3600 });
    expect(await admin.stores.tokenAuthStore.findByIdentityId(identity.id)).not.toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Added, authMethod: "token-auth" });
  });

  test("should refuse a restricted IP list on a plan without IP allowlisting", async () => {
    // Setup
    const { service, admin, identity } = await build();
    admin.isIpAllowlistingAllowed = false;

    // Action
    const result = service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...SETTINGS,
      accessTokenTrustedIps: [{ ipAddress: "10.0.0.0/8" }]
    });

    // Assert
    await expect(result).rejects.toThrow(PLAN_REFUSAL);
    expect(await admin.stores.tokenAuthStore.findByIdentityId(identity.id)).toBeNull();
  });

  test("should refuse an identity that already has Token Auth", async () => {
    // Setup
    const { service, identity } = await build({ attached: true });

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to add Token Auth to already configured identity"
    });
  });
});

describe("TokenAuthService.update", () => {
  test("should replace the trusted IPs and keep the TTLs the update leaves out", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: true });

    // Action
    await service.update({
      actor: buildActor(),
      identityId: identity.id,
      accessTokenTrustedIps: [{ ipAddress: "10.0.0.0/8" }]
    });

    // Assert
    expect((await admin.stores.tokenAuthStore.findByIdentityId(identity.id))?.policy.toJSON()).toMatchObject({
      accessTokenTTL: 3600,
      accessTokenMaxTTL: 7200,
      accessTokenTrustedIps: [{ ipAddress: "10.0.0.0", prefix: 8 }]
    });
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Updated });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
  });

  test("should refuse a TTL above the existing max TTL", async () => {
    // Setup
    const { service, identity } = await build({ attached: true });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 9000 });

    // Assert
    await expect(result).rejects.toThrow("Access token TTL cannot be greater than max TTL");
  });

  test("should refuse an identity without Token Auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 60 });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "The identity does not have token auth" });
  });
});

describe("TokenAuthService.get", () => {
  test("should answer an identity without Token Auth as not found", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "Token Auth configuration not found for identity"
    });
  });
});

describe("TokenAuthService.revoke", () => {
  test("should delete the config and emit the removal", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: true });

    // Action
    await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(await admin.stores.tokenAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.RevokeAuth }]);
  });
});

describe("TokenAuthService.createToken", () => {
  test("should issue a persisted token under its name, emit it as a credential and record the login", async () => {
    // Setup
    const { service, admin, loginService, identity } = await build({ attached: true });

    // Action
    const created = await service.createToken({ actor: buildActor(), identityId: identity.id, name: "deploy" });

    // Assert
    expect(created.token.name).toBe("deploy");
    expect(created.tokenAuth.identityId).toBe(identity.id);
    expect(admin.accessTokenService.issued[0]).toMatchObject({
      persistedName: "deploy",
      input: { identityId: identity.id, authMethod: IdentityAuthMethod.TOKEN_AUTH, orgId: ORG_ID }
    });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.CreateToken }]);
    expect(admin.emitted[0].data).toMatchObject({
      change: IdentityAuthMethodChange.CredentialAdded,
      credentialId: created.token.id,
      credentialName: "deploy"
    });
    expect(loginService.recordedLogins).toEqual([
      { identityId: identity.id, authMethod: IdentityAuthMethod.TOKEN_AUTH }
    ]);
  });

  test("should refuse a token past the plan's per-identity limit and issue nothing", async () => {
    // Setup
    const { service, admin, licenseService, identity, seedToken } = await build({ attached: true });
    licenseService.setPlan(ORG_ID, { platformTokenAuthTokensPerIdentityLimit: 1 });
    await seedToken();

    // Action
    const result = service.createToken({ actor: buildActor(), identityId: identity.id, name: "deploy" });

    // Assert
    await expect(result).rejects.toThrow(
      "Machine identity 'token-identity' already has the maximum of 1 tokens. Revoke tokens you no longer use before creating another."
    );
    expect(admin.accessTokenService.issued).toHaveLength(0);
  });

  test("should refuse a disabled identity with a 400 the admin can act on, and issue nothing", async () => {
    // Setup
    const { service, admin, loginService, identity } = await build({ attached: true, isDisabled: true });

    // Action
    const result = service.createToken({ actor: buildActor(), identityId: identity.id, name: "deploy" });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Machine identity 'token-identity' is disabled. Enable it before creating a token."
    });
    expect(admin.accessTokenService.issued).toHaveLength(0);
    expect(admin.emitted).toHaveLength(0);
    expect(loginService.recordedLogins).toHaveLength(0);
  });

  test("should refuse an identity without Token Auth and issue nothing", async () => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const result = service.createToken({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "The identity does not have Token Auth" });
    expect(admin.accessTokenService.issued).toHaveLength(0);
  });
});

describe("TokenAuthService.listTokens", () => {
  test("should list only the identity's Token Auth tokens", async () => {
    // Setup
    const { service, identity, seedToken } = await build({ attached: true });
    const tokenAuthToken = await seedToken();
    await seedToken(IdentityAuthMethod.UNIVERSAL_AUTH, null);

    // Action
    const { tokens, orgId } = await service.listTokens({
      actor: buildActor(),
      identityId: identity.id,
      offset: 0,
      limit: 20
    });

    // Assert
    expect(orgId).toBe(ORG_ID);
    expect(tokens.map((token) => token.id)).toEqual([tokenAuthToken.id]);
  });
});

describe("TokenAuthService.getToken", () => {
  test("should answer a token of another method as not found", async () => {
    // Setup
    const { service, seedToken } = await build({ attached: true });
    const other = await seedToken(IdentityAuthMethod.UNIVERSAL_AUTH, null);

    // Action
    const result = service.getToken({ actor: buildActor(), tokenId: other.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: `Token with ID ${other.id} not found`
    });
  });
});

describe("TokenAuthService.updateToken", () => {
  test("should rename the token and emit the credential update", async () => {
    // Setup
    const { service, admin, seedToken } = await build({ attached: true });
    const token = await seedToken();

    // Action
    const { token: updated } = await service.updateToken({ actor: buildActor(), tokenId: token.id, name: "renamed" });

    // Assert
    expect(updated.name).toBe("renamed");
    const stored = await admin.stores.accessTokenStore.findForAuthMethod({
      tokenId: token.id,
      authMethod: IdentityAuthMethod.TOKEN_AUTH
    });
    expect(stored?.name).toBe("renamed");
    expect(admin.emitted[0].data).toMatchObject({
      change: IdentityAuthMethodChange.CredentialUpdated,
      credentialName: "renamed"
    });
    expect(admin.checks).toEqual([{ identityId: token.identityId, action: OrgPermissionIdentityActions.CreateToken }]);
  });
});

describe("TokenAuthService.revokeToken", () => {
  test("should revoke the token once and refuse it after", async () => {
    // Setup
    const { service, admin, seedToken } = await build({ attached: true });
    const token = await seedToken();

    // Action
    await service.revokeToken({ actor: buildActor(), tokenId: token.id });
    const again = await service
      .revokeToken({ actor: buildActor(), tokenId: token.id })
      .catch((error: unknown) => error);

    // Assert
    const stored = await admin.stores.accessTokenStore.findForAuthMethod({
      tokenId: token.id,
      authMethod: IdentityAuthMethod.TOKEN_AUTH
    });
    expect(stored?.isRevoked).toBe(true);
    expect(admin.accessTokenService.revokedTokens).toEqual([
      expect.objectContaining({ tokenId: token.id, identityId: token.identityId })
    ]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.CredentialRevoked });
    expect(again).toMatchObject({
      name: "EntityNotFoundError",
      message: `Token with ID ${token.id} not found or already revoked`
    });
  });
});
