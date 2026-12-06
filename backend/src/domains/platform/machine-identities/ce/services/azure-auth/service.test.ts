import { beforeEach, describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { AzureAuth, TAzureAuthSettings } from "../../models/azure-auth";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeAzureIdentityClient } from "../../testing/fake-azure-identity-client";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { AzureAuthService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const TENANT_ID = "tenant-1";
const RESOURCE = "https://management.azure.com/";
const PRINCIPAL_ID = "principal-1";

const SETTINGS = {
  tenantId: TENANT_ID,
  resource: RESOURCE,
  allowedServicePrincipalIds: PRINCIPAL_ID,
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }]
};

const LOGIN = { jwt: "azure-jwt", client: { ipAddress: "203.0.113.7" } };

const build = async ({ attached }: { attached?: Partial<TAzureAuthSettings> } = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const azureClient = new FakeAzureIdentityClient({ tid: TENANT_ID, oid: PRINCIPAL_ID });
  const service = new AzureAuthService({
    azureAuthStore: admin.stores.azureAuthStore,
    azureIdentityClient: azureClient,
    identityLoginService: loginService,
    authMethodAdminService: admin
  });

  const identity = Identity.create({ name: "azure-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  if (attached) {
    await admin.stores.azureAuthStore.insert(
      AzureAuth.create({
        identityId: identity.id,
        policy: AccessTokenPolicy.create({ ...SETTINGS, accessTokenPeriod: 0, accessTokenTrustedIps: [] }),
        tenantId: TENANT_ID,
        resource: RESOURCE,
        allowedServicePrincipalIds: PRINCIPAL_ID,
        ...attached
      })
    );
  }
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: attached ? [IdentityAuthMethod.AZURE_AUTH] : [] });
  return { service, admin, azureClient, identity };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AzureAuthService.login", () => {
  test("should log in an allowed service principal, verifying the token against the stored tenant and resource", async () => {
    // Setup
    const { service, admin, azureClient, identity } = await build({ attached: {} });

    // Action
    const result = await service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    expect(result.azureAuth.identityId).toBe(identity.id);
    expect(azureClient.requests).toEqual([{ tenantId: TENANT_ID, resource: RESOURCE, jwt: "azure-jwt" }]);
    expect(admin.accessTokenService.issued).toHaveLength(1);
  });

  test("should refuse a token from another tenant, issuing nothing", async () => {
    // Setup
    const { service, admin, azureClient, identity } = await build({ attached: {} });
    azureClient.caller = { tid: "tenant-2", oid: PRINCIPAL_ID };

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(result).rejects.toMatchObject({
      message: "Tenant ID mismatch",
      details: {
        reasonCode: "tenant_id_mismatch",
        identityId: identity.id,
        orgId: ORG_ID,
        identityName: "azure-identity"
      }
    });
    expect(admin.accessTokenService.issued).toHaveLength(0);
  });

  test("should refuse a service principal not on the list", async () => {
    // Setup
    const { service, azureClient, identity } = await build({ attached: {} });
    azureClient.caller = { tid: TENANT_ID, oid: "principal-9" };

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toMatchObject({
      message: "Service principal 'principal-9' not allowed",
      details: { reasonCode: "service_principal_not_allowed" }
    });
  });

  test("should pass a refused token through unchanged", async () => {
    // Setup
    const { service, azureClient, identity } = await build({ attached: {} });
    azureClient.error = new Error("jwt expired");

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toBe(azureClient.error);
  });

  test("should answer an identity without Azure Auth as not found before contacting Azure", async () => {
    // Setup
    const { service, azureClient, identity } = await build();

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "Azure auth method not found for identity, did you configure Azure Auth?"
    });
    expect(azureClient.requests).toHaveLength(0);
  });
});

describe("AzureAuthService.attach", () => {
  test("should store the config, emit the change and check EditAuth", async () => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const attached = await service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    expect(attached).toMatchObject({ identityId: identity.id, orgId: ORG_ID, tenantId: TENANT_ID, resource: RESOURCE });
    expect(await admin.stores.azureAuthStore.findByIdentityId(identity.id)).not.toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Added, authMethod: "azure-auth" });
  });

  test("should refuse an identity that already has Azure Auth", async () => {
    // Setup
    const { service, identity } = await build({ attached: {} });

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to add Azure Auth to already configured identity"
    });
  });
});

describe("AzureAuthService.update", () => {
  test("should check a TTL left out against the stored max TTL", async () => {
    // Setup
    const { service, identity } = await build({ attached: {} });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenMaxTTL: 3600 });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "Access token TTL cannot be greater than max TTL" });
  });

  test("should write the settings given and keep the rest", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: {} });

    // Action
    await service.update({ actor: buildActor(), identityId: identity.id, tenantId: "tenant-2", accessTokenTTL: 1800 });

    // Assert
    expect((await admin.stores.azureAuthStore.findByIdentityId(identity.id))?.toJSON()).toMatchObject({
      tenantId: "tenant-2",
      resource: RESOURCE,
      allowedServicePrincipalIds: PRINCIPAL_ID,
      accessTokenTTL: 1800,
      accessTokenMaxTTL: 7200
    });
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Updated });
  });

  test("should answer an identity without Azure Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 1800 });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "RuleViolationError", message: "Failed to update Azure Auth" });
  });
});

describe("AzureAuthService.get", () => {
  test("should answer the config with the org and check Read", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: {} });

    // Action
    const found = await service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(found).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.Read }]);
  });

  test("should answer an identity without Azure Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have Azure Auth attached"
    });
  });
});

describe("AzureAuthService.revoke", () => {
  test("should delete the config and emit the removal", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: {} });

    // Action
    const revoked = await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(revoked).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(await admin.stores.azureAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.RevokeAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
  });

  test("should refuse an identity without Azure Auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have azure auth"
    });
  });
});
