import { beforeEach, describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { logger } from "@app/lib/logger";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { GcpAuth, TGcpAuthSettings } from "../../models/gcp-auth";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeGcpIdentityClient } from "../../testing/fake-gcp-identity-client";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { GcpAuthService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const SERVICE_ACCOUNT = "gce-sa@my-project.iam.gserviceaccount.com";
const BINDING_MESSAGE = "Configure at least one allowed GCP service account";
const COMPUTE_ENGINE = {
  instance_creation_timestamp: 1700000000,
  instance_id: "3802628075545820873",
  instance_name: "test-instance",
  project_id: "my-project",
  project_number: 123456789,
  zone: "us-central1-a"
};

const SETTINGS = {
  type: "gce" as const,
  allowedServiceAccounts: SERVICE_ACCOUNT,
  allowedProjects: "",
  allowedZones: "",
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }]
};

const LOGIN = { jwt: "gcp-jwt", client: { ipAddress: "203.0.113.7" } };

const build = async ({ attached }: { attached?: Partial<TGcpAuthSettings> } = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const gcpClient = new FakeGcpIdentityClient({ email: SERVICE_ACCOUNT, computeEngineDetails: COMPUTE_ENGINE });
  const service = new GcpAuthService({
    gcpAuthStore: admin.stores.gcpAuthStore,
    gcpIdentityClient: gcpClient,
    identityLoginService: loginService,
    authMethodAdminService: admin
  });

  const identity = Identity.create({ name: "gce-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  if (attached) {
    // Restored so a test can seed a config stored before attach required a binding.
    const created = GcpAuth.create({
      identityId: identity.id,
      policy: AccessTokenPolicy.create({ ...SETTINGS, accessTokenPeriod: 0, accessTokenTrustedIps: [] }),
      type: "gce",
      allowedServiceAccounts: SERVICE_ACCOUNT,
      allowedProjects: null,
      allowedZones: null
    });
    await admin.stores.gcpAuthStore.insert(
      GcpAuth.restore({
        ...created.toJSON(),
        allowedServiceAccounts: null,
        allowedProjects: null,
        allowedZones: null,
        ...attached
      })
    );
  }
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: attached ? [IdentityAuthMethod.GCP_AUTH] : [] });
  return { service, admin, gcpClient, identity };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GcpAuthService.login", () => {
  test("should log in an allowed service account, verifying the token with the identity as audience", async () => {
    // Setup
    const { service, admin, gcpClient, identity } = await build({
      attached: { type: "gce", allowedServiceAccounts: SERVICE_ACCOUNT }
    });

    // Action
    const result = await service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    expect(result.gcpAuth.identityId).toBe(identity.id);
    expect(gcpClient.requests).toEqual([{ type: "gce", audience: identity.id, jwt: "gcp-jwt" }]);
    expect(admin.accessTokenService.issued).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test("should refuse a GCE token with no Compute Engine details when projects restrict, issuing nothing", async () => {
    // Setup
    const { service, admin, gcpClient, identity } = await build({
      attached: { type: "gce", allowedProjects: "my-project" }
    });
    gcpClient.caller = { email: SERVICE_ACCOUNT };

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(result).rejects.toMatchObject({
      message: "Access denied: GCP identity token is missing the Compute Engine details required to verify it.",
      details: {
        reasonCode: "compute_engine_details_missing",
        identityId: identity.id,
        orgId: ORG_ID,
        identityName: "gce-identity"
      }
    });
    expect(admin.accessTokenService.issued).toHaveLength(0);
  });

  test("should allow an identity with no binding and log a warning", async () => {
    // Setup
    const { service, identity } = await build({ attached: { type: "iam" } });

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).resolves.toMatchObject({ accessToken: expect.any(String) as string });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(identity.id));
  });

  test("should pass a refused token through unchanged", async () => {
    // Setup
    const { service, gcpClient, identity } = await build({ attached: { allowedServiceAccounts: SERVICE_ACCOUNT } });
    gcpClient.error = Object.assign(new Error("Invalid GCP ID token"), { name: "UnauthorizedError" });

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toBe(gcpClient.error);
  });

  test("should answer an identity without GCP Auth as not found before contacting GCP", async () => {
    // Setup
    const { service, gcpClient, identity } = await build();

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "GCP auth method not found for identity, did you configure GCP auth?"
    });
    expect(gcpClient.requests).toHaveLength(0);
  });
});

describe("GcpAuthService.attach", () => {
  test("should store the config, emit the change and check EditAuth", async () => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const attached = await service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    expect(attached).toMatchObject({ identityId: identity.id, orgId: ORG_ID, allowedServiceAccounts: SERVICE_ACCOUNT });
    expect(await admin.stores.gcpAuthStore.findByIdentityId(identity.id)).not.toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Added, authMethod: "gcp-auth" });
  });

  test.each([
    { type: "gce" as const, allowedServiceAccounts: "" },
    { type: "gce" as const, allowedServiceAccounts: "", allowedZones: "us-central1-a" },
    { type: "iam" as const, allowedServiceAccounts: ", " },
    { type: "iam" as const, allowedServiceAccounts: "", allowedProjects: "my-project" }
  ])("should refuse a config with no binding and store nothing: %o", async (settings) => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS, ...settings });

    // Assert
    await expect(result).rejects.toThrow(BINDING_MESSAGE);
    expect(await admin.stores.gcpAuthStore.findByIdentityId(identity.id)).toBeNull();
  });

  test("should refuse an identity that already has GCP Auth", async () => {
    // Setup
    const { service, identity } = await build({ attached: { allowedServiceAccounts: SERVICE_ACCOUNT } });

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to add GCP Auth to already configured identity"
    });
  });
});

describe("GcpAuthService.update", () => {
  test("should refuse clearing the last binding and leave the stored config alone", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: { allowedServiceAccounts: SERVICE_ACCOUNT } });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, allowedServiceAccounts: "" });

    // Assert
    await expect(result).rejects.toThrow(BINDING_MESSAGE);
    expect((await admin.stores.gcpAuthStore.findByIdentityId(identity.id))?.toJSON().allowedServiceAccounts).toBe(
      SERVICE_ACCOUNT
    );
  });

  test("should refuse a change to an identity that has no binding and does not add one", async () => {
    // Setup
    const { service, identity } = await build({ attached: { type: "gce" } });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 1800 });

    // Assert
    await expect(result).rejects.toThrow(BINDING_MESSAGE);
  });

  test("should refuse switching a project-bound GCE identity to IAM", async () => {
    // Setup
    const { service, identity } = await build({ attached: { type: "gce", allowedProjects: "my-project" } });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, type: "iam" });

    // Assert
    await expect(result).rejects.toThrow(BINDING_MESSAGE);
  });

  test("should refuse a broken binding before checking the TTLs, as legacy did", async () => {
    // Setup
    const { service, identity } = await build({ attached: { type: "gce", allowedProjects: "my-project" } });

    // Action
    const result = service.update({
      actor: buildActor(),
      identityId: identity.id,
      type: "iam",
      accessTokenTTL: 7200,
      accessTokenMaxTTL: 3600
    });

    // Assert
    await expect(result).rejects.toThrow(BINDING_MESSAGE);
  });

  test("should check a TTL left out against the stored max TTL", async () => {
    // Setup
    const { service, identity } = await build({ attached: { allowedServiceAccounts: SERVICE_ACCOUNT } });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenMaxTTL: 3600 });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "Access token TTL cannot be greater than max TTL" });
  });

  test("should write the TTL and keep the lists on a TTL-only update", async () => {
    // Setup
    const { service, admin, identity } = await build({
      attached: { allowedServiceAccounts: SERVICE_ACCOUNT, allowedZones: "us-central1-a" }
    });

    // Action
    await service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 1800 });

    // Assert
    expect((await admin.stores.gcpAuthStore.findByIdentityId(identity.id))?.toJSON()).toMatchObject({
      accessTokenTTL: 1800,
      accessTokenMaxTTL: 7200,
      allowedServiceAccounts: SERVICE_ACCOUNT,
      allowedZones: "us-central1-a"
    });
  });

  test("should answer an identity without GCP Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 1800 });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "RuleViolationError", message: "Failed to update GCP Auth" });
  });
});

describe("GcpAuthService.get", () => {
  test("should answer the config with the org and check Read", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: { allowedServiceAccounts: SERVICE_ACCOUNT } });

    // Action
    const found = await service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(found).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.Read }]);
  });

  test("should answer an identity without GCP Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have GCP Auth attached"
    });
  });
});

describe("GcpAuthService.revoke", () => {
  test("should delete the config and emit the removal", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: { allowedServiceAccounts: SERVICE_ACCOUNT } });

    // Action
    const revoked = await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(revoked).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(await admin.stores.gcpAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.RevokeAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
  });

  test("should refuse an identity without GCP Auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have gcp auth"
    });
  });
});
