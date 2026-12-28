import { beforeEach, describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { AliCloudAuth } from "../../models/alicloud-auth";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { FakeAliCloudStsClient } from "../../testing/fake-alicloud-sts-client";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { AliCloudAuthService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const ROLE_ARN = "acs:ram::1234567890123456:role/app";
const USER_ARN = "acs:ram::1234567890123456:user/ci";

const SETTINGS = {
  allowedArns: ROLE_ARN,
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }]
};

const SIGNED_REQUEST = {
  Action: "GetCallerIdentity",
  Format: "JSON",
  Version: "2015-04-01",
  AccessKeyId: "LTAI5tExample",
  SignatureMethod: "HMAC-SHA1",
  Timestamp: "2024-01-01T00:00:00Z",
  SignatureVersion: "1.0",
  SignatureNonce: "nonce-1",
  Signature: "c2lnbmF0dXJl"
};

const LOGIN = { ...SIGNED_REQUEST, client: { ipAddress: "203.0.113.7" } };

const build = async ({ attached }: { attached?: boolean } = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const stsClient = new FakeAliCloudStsClient({ arn: ROLE_ARN });
  const service = new AliCloudAuthService({
    aliCloudAuthStore: admin.stores.aliCloudAuthStore,
    aliCloudStsClient: stsClient,
    identityLoginService: loginService,
    authMethodAdminService: admin
  });

  const identity = Identity.create({ name: "alicloud-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  if (attached) {
    await admin.stores.aliCloudAuthStore.insert(
      AliCloudAuth.create({
        identityId: identity.id,
        policy: AccessTokenPolicy.create({ ...SETTINGS, accessTokenPeriod: 0, accessTokenTrustedIps: [] }),
        allowedArns: ROLE_ARN
      })
    );
  }
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: attached ? [IdentityAuthMethod.ALICLOUD_AUTH] : [] });
  return { service, admin, stsClient, identity };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AliCloudAuthService.login", () => {
  test("should log in an allowed ARN, replaying only the signed request to STS", async () => {
    // Setup
    const { service, admin, stsClient, identity } = await build({ attached: true });

    // Action
    const result = await service.login({ identityId: identity.id, organizationSlug: "org", ...LOGIN });

    // Assert
    expect(result.aliCloudAuth.identityId).toBe(identity.id);
    expect(stsClient.requests).toEqual([{ identityId: identity.id, signedRequest: SIGNED_REQUEST }]);
    expect(admin.accessTokenService.issued).toHaveLength(1);
  });

  test("should refuse an ARN not on the list, issuing nothing", async () => {
    // Setup
    const { service, admin, stsClient, identity } = await build({ attached: true });
    stsClient.caller = { arn: USER_ARN };

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(result).rejects.toMatchObject({
      message: "Access denied: Alibaba Cloud account ARN not allowed.",
      details: {
        reasonCode: "arn_not_allowed",
        identityId: identity.id,
        orgId: ORG_ID,
        identityName: "alicloud-identity"
      }
    });
    expect(admin.accessTokenService.issued).toHaveLength(0);
  });

  test("should pass an STS failure through unchanged", async () => {
    // Setup
    const { service, stsClient, identity } = await build({ attached: true });
    stsClient.error = new Error("Request failed with status code 400");

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toBe(stsClient.error);
  });

  test("should answer an identity without Alibaba Cloud Auth as not found before contacting STS", async () => {
    // Setup
    const { service, stsClient, identity } = await build();

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "Alibaba Cloud auth method not found for identity, did you configure Alibaba Cloud auth?"
    });
    expect(stsClient.requests).toHaveLength(0);
  });
});

describe("AliCloudAuthService.attach", () => {
  test("should store an iam config, emit the change and check EditAuth", async () => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const attached = await service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    expect(attached).toMatchObject({ identityId: identity.id, orgId: ORG_ID, type: "iam", allowedArns: ROLE_ARN });
    expect(await admin.stores.aliCloudAuthStore.findByIdentityId(identity.id)).not.toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
    expect(admin.emitted[0].data).toMatchObject({
      change: IdentityAuthMethodChange.Added,
      authMethod: "alicloud-auth"
    });
  });

  test("should refuse an identity that already has Alibaba Cloud Auth", async () => {
    // Setup
    const { service, identity } = await build({ attached: true });

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to add Alibaba Cloud Auth to already configured identity"
    });
  });
});

describe("AliCloudAuthService.update", () => {
  test("should check a max TTL left out against the stored TTL", async () => {
    // Setup
    const { service, identity } = await build({ attached: true });

    // Action
    const result = service.update({
      actor: buildActor(),
      identityId: identity.id,
      allowedArns: ROLE_ARN,
      accessTokenTTL: 9000
    });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "Access token TTL cannot be greater than max TTL" });
  });

  test("should replace the ARNs and keep the policy fields left out", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: true });

    // Action
    await service.update({ actor: buildActor(), identityId: identity.id, allowedArns: USER_ARN });

    // Assert
    expect((await admin.stores.aliCloudAuthStore.findByIdentityId(identity.id))?.toJSON()).toMatchObject({
      allowedArns: USER_ARN,
      accessTokenTTL: 3600,
      accessTokenMaxTTL: 7200
    });
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Updated });
  });

  test("should answer an identity without Alibaba Cloud Auth as not found", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, allowedArns: ROLE_ARN });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "The identity does not have Alibaba Cloud Auth attached"
    });
  });
});

describe("AliCloudAuthService.get", () => {
  test("should answer the config with the org and check Read", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: true });

    // Action
    const found = await service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(found).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.Read }]);
  });

  test("should answer an identity without Alibaba Cloud Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have Alibaba Cloud Auth attached"
    });
  });
});

describe("AliCloudAuthService.revoke", () => {
  test("should delete the config and emit the removal", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: true });

    // Action
    const revoked = await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(revoked).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(await admin.stores.aliCloudAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.RevokeAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
  });

  test("should refuse an identity without Alibaba Cloud Auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have Alibaba Cloud auth"
    });
  });
});
