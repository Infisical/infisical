import { beforeEach, describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { logger } from "@app/lib/logger";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { AwsAuth } from "../../models/aws-auth";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeAwsStsClient } from "../../testing/fake-aws-sts-client";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { AwsAuthService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const ACCOUNT_ID = "123456789012";
const ROLE_ARN = `arn:aws:iam::${ACCOUNT_ID}:role/app-role`;
const BINDING_MESSAGE = "Configure at least one allowed AWS account ID or principal ARN.";

const SETTINGS = {
  stsEndpoint: "https://sts.amazonaws.com/",
  allowedPrincipalArns: "",
  allowedAccountIds: ACCOUNT_ID,
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }]
};

const LOGIN = {
  iamHttpRequestMethod: "POST",
  iamRequestBody: "body",
  iamRequestHeaders: "headers",
  client: { ipAddress: "203.0.113.7" }
};

const build = async ({ attached }: { attached?: { allowedAccountIds: string; allowedPrincipalArns: string } } = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const stsClient = new FakeAwsStsClient({
    accountId: ACCOUNT_ID,
    arn: `arn:aws:sts::${ACCOUNT_ID}:assumed-role/app-role/session`,
    userId: "AROA:session"
  });
  const service = new AwsAuthService({
    awsAuthStore: admin.stores.awsAuthStore,
    awsStsClient: stsClient,
    identityLoginService: loginService,
    authMethodAdminService: admin
  });

  const identity = Identity.create({ name: "aws-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  if (attached) {
    // Restored so a test can seed a config stored before attach required a binding.
    const created = AwsAuth.create({
      identityId: identity.id,
      policy: AccessTokenPolicy.create({ ...SETTINGS, accessTokenPeriod: 0, accessTokenTrustedIps: [] }),
      stsEndpoint: SETTINGS.stsEndpoint,
      allowedAccountIds: ACCOUNT_ID,
      allowedPrincipalArns: ""
    });
    await admin.stores.awsAuthStore.insert(AwsAuth.restore({ ...created.toJSON(), ...attached }));
  }
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: attached ? [IdentityAuthMethod.AWS_AUTH] : [] });
  return { service, admin, loginService, stsClient, identity };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AwsAuthService.login", () => {
  test("should log in a caller from an allowed account and carry the caller in the token", async () => {
    // Setup
    const { service, admin, identity } = await build({
      attached: { allowedAccountIds: ACCOUNT_ID, allowedPrincipalArns: "" }
    });

    // Action
    const result = await service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    expect(result.awsAuth.identityId).toBe(identity.id);
    expect(admin.accessTokenService.issued[0].input.identityAuth).toEqual({
      aws: {
        accountId: ACCOUNT_ID,
        arn: `arn:aws:sts::${ACCOUNT_ID}:assumed-role/app-role/session`,
        userId: "AROA:session",
        partition: "aws",
        service: "sts",
        resourceType: "assumed-role",
        resourceName: "app-role"
      }
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test("should allow an identity with no account ID or principal ARN and log a warning", async () => {
    // Setup
    const { service, identity } = await build({ attached: { allowedAccountIds: "", allowedPrincipalArns: "" } });

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).resolves.toMatchObject({ accessToken: expect.any(String) as string });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(identity.id));
  });

  test("should refuse a caller outside the allowed account with the details the failure audit reads", async () => {
    // Setup
    const { service, identity } = await build({
      attached: { allowedAccountIds: "999999999999", allowedPrincipalArns: "" }
    });

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(result).rejects.toMatchObject({
      message: "Access denied: AWS account ID not allowed.",
      details: {
        reasonCode: "account_id_not_allowed",
        identityId: identity.id,
        orgId: ORG_ID,
        identityName: "aws-identity"
      }
    });
  });

  test("should refuse an account root principal and issue no token", async () => {
    // Setup
    const { service, admin, stsClient, identity } = await build({
      attached: { allowedAccountIds: ACCOUNT_ID, allowedPrincipalArns: "" }
    });
    stsClient.caller = { accountId: ACCOUNT_ID, arn: `arn:aws:iam::${ACCOUNT_ID}:root`, userId: ACCOUNT_ID };

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(result).rejects.toMatchObject({
      message: "Access denied: AWS account root principals cannot use AWS Auth.",
      details: {
        reasonCode: "root_principal_not_supported",
        identityId: identity.id,
        orgId: ORG_ID,
        identityName: "aws-identity"
      }
    });
    expect(admin.accessTokenService.issued).toHaveLength(0);
  });

  test("should answer an identity without AWS Auth as not found before contacting AWS", async () => {
    // Setup
    const { service, stsClient, identity } = await build();

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "AWS auth method not found for identity, did you configure AWS auth?"
    });
    expect(stsClient.requests).toHaveLength(0);
  });
});

describe("AwsAuthService.attach", () => {
  test("should store the config, emit the change and check EditAuth", async () => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const attached = await service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    expect(attached).toMatchObject({ identityId: identity.id, orgId: ORG_ID, allowedAccountIds: ACCOUNT_ID });
    expect(await admin.stores.awsAuthStore.findByIdentityId(identity.id)).not.toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Added, authMethod: "aws-auth" });
  });

  test("should refuse a config with no account ID or principal ARN and store nothing", async () => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const result = service.attach({
      actor: buildActor(),
      identityId: identity.id,
      ...SETTINGS,
      allowedAccountIds: "",
      allowedPrincipalArns: ""
    });

    // Assert
    await expect(result).rejects.toThrow(BINDING_MESSAGE);
    expect(await admin.stores.awsAuthStore.findByIdentityId(identity.id)).toBeNull();
  });

  test("should refuse an identity that already has AWS Auth", async () => {
    // Setup
    const { service, identity } = await build({
      attached: { allowedAccountIds: ACCOUNT_ID, allowedPrincipalArns: "" }
    });

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to add AWS Auth to already configured identity"
    });
  });
});

describe("AwsAuthService.update", () => {
  test("should refuse clearing the last allow list and leave the stored config alone", async () => {
    // Setup
    const { service, admin, identity } = await build({
      attached: { allowedAccountIds: ACCOUNT_ID, allowedPrincipalArns: "" }
    });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, allowedAccountIds: "" });

    // Assert
    await expect(result).rejects.toThrow(BINDING_MESSAGE);
    expect((await admin.stores.awsAuthStore.findByIdentityId(identity.id))?.toJSON().allowedAccountIds).toBe(
      ACCOUNT_ID
    );
  });

  test("should refuse a change to an identity that has no binding and does not add one", async () => {
    // Setup
    const { service, identity } = await build({ attached: { allowedAccountIds: "", allowedPrincipalArns: "" } });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 1800 });

    // Assert
    await expect(result).rejects.toThrow(BINDING_MESSAGE);
  });

  test("should allow clearing one list while the other stays set", async () => {
    // Setup
    const { service, identity } = await build({
      attached: { allowedAccountIds: ACCOUNT_ID, allowedPrincipalArns: ROLE_ARN }
    });

    // Action
    const updated = await service.update({ actor: buildActor(), identityId: identity.id, allowedAccountIds: "" });

    // Assert
    expect(updated).toMatchObject({ allowedAccountIds: "", allowedPrincipalArns: ROLE_ARN });
  });

  test("should leave the stored lists alone on a TTL-only update", async () => {
    // Setup
    const { service, admin, identity } = await build({
      attached: { allowedAccountIds: ACCOUNT_ID, allowedPrincipalArns: "" }
    });

    // Action
    await service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 1800 });

    // Assert
    expect((await admin.stores.awsAuthStore.findByIdentityId(identity.id))?.toJSON()).toMatchObject({
      accessTokenTTL: 1800,
      accessTokenMaxTTL: 7200,
      allowedAccountIds: ACCOUNT_ID,
      allowedPrincipalArns: ""
    });
  });

  test("should answer an identity without AWS Auth as not found", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 1800 });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "The identity does not have AWS Auth attached"
    });
  });
});

describe("AwsAuthService.get", () => {
  test("should answer an identity without AWS Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have AWS Auth attached"
    });
  });
});

describe("AwsAuthService.revoke", () => {
  test("should delete the config and emit the removal", async () => {
    // Setup
    const { service, admin, identity } = await build({
      attached: { allowedAccountIds: ACCOUNT_ID, allowedPrincipalArns: "" }
    });

    // Action
    const revoked = await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(revoked).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(await admin.stores.awsAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.RevokeAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
  });

  test("should refuse an identity without AWS Auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "The identity does not have aws auth" });
  });
});
