import { beforeEach, describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { OciAuth } from "../../models/oci-auth";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { FakeOciIdentityClient } from "../../testing/fake-oci-identity-client";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { OciAuthService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const TENANCY = "ocid1.tenancy.oc1..aaaaaaaatenancy";
const USER_OCID = "ocid1.user.oc1..aaaaaaaauser";
const USERNAME = "app@example.com";
const signedBy = (userOcid: string) =>
  `Signature version="1",keyId="${TENANCY}/${userOcid}/20:3b:97",algorithm="rsa-sha256",signature="abc=="`;

const HEADERS = {
  authorization: signedBy(USER_OCID),
  host: "identity.us-ashburn-1.oraclecloud.com",
  date: "Mon, 01 Jan 2024 00:00:00 GMT"
};

const SETTINGS = {
  tenancyOcid: TENANCY,
  allowedUsernames: USERNAME,
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }]
};

const LOGIN = { userOcid: USER_OCID, headers: HEADERS, client: { ipAddress: "203.0.113.7" } };

const build = async ({ attached }: { attached?: boolean } = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const ociClient = new FakeOciIdentityClient({ compartmentId: TENANCY, name: USERNAME });
  const service = new OciAuthService({
    ociAuthStore: admin.stores.ociAuthStore,
    ociIdentityClient: ociClient,
    identityLoginService: loginService,
    authMethodAdminService: admin
  });

  const identity = Identity.create({ name: "oci-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  if (attached) {
    await admin.stores.ociAuthStore.insert(
      OciAuth.create({
        identityId: identity.id,
        policy: AccessTokenPolicy.create({ ...SETTINGS, accessTokenPeriod: 0, accessTokenTrustedIps: [] }),
        tenancyOcid: TENANCY,
        allowedUsernames: USERNAME
      })
    );
  }
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: attached ? [IdentityAuthMethod.OCI_AUTH] : [] });
  return { service, admin, ociClient, identity };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("OciAuthService.login", () => {
  test("should log in an allowed user of the tenancy, replaying the signed request", async () => {
    // Setup
    const { service, admin, ociClient, identity } = await build({ attached: true });

    // Action
    const result = await service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    expect(result.ociAuth.identityId).toBe(identity.id);
    expect(ociClient.requests).toEqual([{ identityId: identity.id, userOcid: USER_OCID, headers: HEADERS }]);
    expect(admin.accessTokenService.issued).toHaveLength(1);
  });

  test("should refuse a host other than OCI Identity as a bad request before contacting it", async () => {
    // Setup
    const { service, ociClient, identity } = await build({ attached: true });

    // Action
    const result = service.login({
      identityId: identity.id,
      ...LOGIN,
      headers: { ...HEADERS, host: "attacker.example" }
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toMatchObject({
      message: "Invalid OCI host format. Expected format: identity.<region>.oraclecloud.com"
    });
    expect(ociClient.requests).toHaveLength(0);
  });

  test("should refuse a signature that is not a user API key signature as a bad request", async () => {
    // Setup
    const { service, ociClient, identity } = await build({ attached: true });

    // Action
    const result = service.login({
      identityId: identity.id,
      ...LOGIN,
      headers: { ...HEADERS, authorization: 'Signature version="1",keyId="ST$token",signature="abc=="' }
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toMatchObject({
      message:
        "Invalid OCI signature: the authorization header must be signed by an OCI user API key (keyId in the form <tenancy-ocid>/<user-ocid>/<fingerprint>)."
    });
    expect(ociClient.requests).toHaveLength(0);
  });

  test("should refuse a request signed by another user before contacting OCI", async () => {
    // Setup
    const { service, ociClient, identity } = await build({ attached: true });

    // Action
    const result = service.login({
      identityId: identity.id,
      ...LOGIN,
      headers: { ...HEADERS, authorization: signedBy("ocid1.user.oc1..aaaaaaaaother") }
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(result).rejects.toMatchObject({
      message: "Access denied: the OCI user that signed the request does not match the provided user OCID.",
      details: { reasonCode: "signer_mismatch", identityId: identity.id, orgId: ORG_ID, identityName: "oci-identity" }
    });
    expect(ociClient.requests).toHaveLength(0);
  });

  test.each([
    {
      caller: { compartmentId: "ocid1.tenancy.oc1..other", name: USERNAME },
      reasonCode: "tenancy_not_allowed",
      message: "Access denied: OCI account isn't part of tenancy."
    },
    {
      caller: { compartmentId: TENANCY, name: "ci" },
      reasonCode: "username_not_allowed",
      message: "Access denied: OCI account username not allowed."
    }
  ])("should refuse $reasonCode, issuing nothing", async ({ caller, reasonCode, message }) => {
    // Setup
    const { service, admin, ociClient, identity } = await build({ attached: true });
    ociClient.caller = caller;

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toMatchObject({ message, details: { reasonCode } });
    expect(admin.accessTokenService.issued).toHaveLength(0);
  });

  test("should answer an identity without OCI Auth as not found", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.login({ identityId: identity.id, ...LOGIN });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "OCI auth method not found for identity, did you configure OCI auth?"
    });
  });
});

describe("OciAuthService.attach", () => {
  test("should store an iam config, emit the change and check EditAuth", async () => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const attached = await service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    expect(attached).toMatchObject({ identityId: identity.id, orgId: ORG_ID, type: "iam", tenancyOcid: TENANCY });
    expect(await admin.stores.ociAuthStore.findByIdentityId(identity.id)).not.toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Added, authMethod: "oci-auth" });
  });

  test("should refuse an identity that already has OCI Auth", async () => {
    // Setup
    const { service, identity } = await build({ attached: true });

    // Action
    const result = service.attach({ actor: buildActor(), identityId: identity.id, ...SETTINGS });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to add OCI Auth to already configured identity"
    });
  });
});

describe("OciAuthService.update", () => {
  test("should clear the usernames when given null and keep the policy fields left out", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: true });

    // Action
    await service.update({
      actor: buildActor(),
      identityId: identity.id,
      tenancyOcid: TENANCY,
      allowedUsernames: null
    });

    // Assert
    expect((await admin.stores.ociAuthStore.findByIdentityId(identity.id))?.toJSON()).toMatchObject({
      allowedUsernames: null,
      accessTokenTTL: 3600,
      accessTokenMaxTTL: 7200
    });
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Updated });
  });

  test("should answer an identity without OCI Auth as not found", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.update({
      actor: buildActor(),
      identityId: identity.id,
      tenancyOcid: TENANCY,
      allowedUsernames: null
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "The identity does not have OCI Auth attached"
    });
  });
});

describe("OciAuthService.get", () => {
  test("should answer the config with the org and check Read", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: true });

    // Action
    const found = await service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(found).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.Read }]);
  });

  test("should answer an identity without OCI Auth as a bad request", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have OCI Auth attached"
    });
  });
});

describe("OciAuthService.revoke", () => {
  test("should delete the config and emit the removal", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: true });

    // Action
    const revoked = await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(revoked).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(await admin.stores.ociAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.RevokeAuth }]);
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
  });

  test("should refuse an identity without OCI Auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have OCI auth"
    });
  });
});
