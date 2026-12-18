import { describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { PERMISSION_BOUNDARY_ERROR_NAME, PermissionDeniedError } from "@app/domains/lib/errors";
import { ActorPermission, Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { userPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { AccessToken } from "../../models/access-token";
import { TrustedIpsSubject } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { tokenAuthFactory } from "../../testing/auth-method-factories";
import { buildMachineIdentitiesStores } from "../../testing/build-machine-identities-stores";
import { FakeAccessTokenService } from "../../testing/fake-access-token-service";
import {
  buildActor,
  MANAGE_ALL,
  ORG_ID,
  ORG_ROLE_RULES,
  PROJECT_ID,
  PROJECT_ROLE_RULES
} from "../../testing/identity-services-fixture";
import { TOrgMemberIdentity } from "../dependencies";
import { AuthMethodAdminService } from "./service";

type TRules = typeof MANAGE_ALL;

const INSTANCE_ADMIN_REFUSAL =
  "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges";

const build = ({
  actorRules = MANAGE_ALL,
  targetRules = [],
  adminIdentityIds = [],
  ipAllowlisting = false
}: { actorRules?: TRules; targetRules?: TRules[]; adminIdentityIds?: string[]; ipAllowlisting?: boolean } = {}) => {
  const stores = buildMachineIdentitiesStores();
  const accessTokenService = new FakeAccessTokenService();
  const eventEmitterService = new FakeEventEmitterService();
  const licenseService = new FakeLicenseService().setPlan(ORG_ID, { ipAllowlisting });
  const members = new Map<string, TOrgMemberIdentity>();
  const actorPermission = ({ actor }: { actor: TActorContext }) =>
    Promise.resolve(
      ActorPermission.of({
        rules: actorRules as never,
        usesNewPrivilegeSystem: actor.org.shouldUseNewPrivilegeSystem
      })
    );
  const targetGrants = async () => targetRules.map((rules) => Permission.fromRules({ rules: rules as never }));
  const projectPermissionService = {
    getProjectPermission: vi.fn(actorPermission),
    getGrantPermissions: vi.fn(targetGrants)
  };
  const service = new AuthMethodAdminService({
    transactionRunner: stores.transactionRunner,
    identityDirectory: {
      findOrgMemberIdentity: async ({ identityId }: { identityId: string }) => members.get(identityId) ?? null
    },
    orgPermissionService: { getOrgPermission: actorPermission, getGrantPermissions: targetGrants },
    projectPermissionService,
    folderGrantPermissions: {
      getProjectPermissionWithFolderGrants: actorPermission,
      getFolderGrantPermissions: async () => []
    },
    actorGrantsService: { getActorGrants: async () => ({}) },
    instanceConfigService: new FakeInstanceConfigService({ settings: { adminIdentityIds } }),
    licenseService,
    eventEmitterService,
    accessTokenService
  } as never);

  const seed = async ({
    orgId = ORG_ID,
    projectId,
    authMethods = [],
    identity = Identity.create({ name: "ci", orgId, projectId })
  }: { orgId?: string; projectId?: string; authMethods?: IdentityAuthMethod[]; identity?: Identity } = {}) => {
    await stores.identityStore.insert(identity);
    members.set(identity.id, { identity: identity.toJSON(), authMethods });
    return identity;
  };

  return { service, stores, accessTokenService, eventEmitterService, projectPermissionService, seed };
};

const AUTH_EDITOR: TRules = [
  { subject: "identity", action: ["read", "create", "edit", "edit-auth", "revoke-auth", "create-token"] }
];

const policy = (accessTokenTTL: number, accessTokenMaxTTL: number) => ({ accessTokenTTL, accessTokenMaxTTL });

describe("AuthMethodAdminService.assertCanManage", () => {
  test("should return the identity with its auth methods when the actor may manage it", async () => {
    // Setup
    const { service, seed } = build();
    const identity = await seed({ authMethods: [IdentityAuthMethod.AWS_AUTH] });

    // Action
    const managed = await service.assertCanManage({
      actor: buildActor(),
      identityId: identity.id,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add aws auth to identity with more privileged role"
    });

    // Assert
    expect(managed.identity.id).toBe(identity.id);
    expect(managed.orgId).toBe(ORG_ID);
    expect(managed.authMethods).toEqual([IdentityAuthMethod.AWS_AUTH]);
  });

  test("should answer an identity outside the actor's org as not found", async () => {
    // Setup
    const { service } = build();

    // Action
    const refused = service.assertCanManage({
      actor: buildActor(),
      identityId: "missing",
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add aws auth to identity with more privileged role"
    });

    // Assert
    await expect(refused).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "Failed to find identity with ID missing"
    });
  });

  test("should answer a missing identity with the route's own message when one is given", async () => {
    // Setup
    const { service } = build();

    // Action
    const refused = service.assertCanManage({
      actor: buildActor(),
      identityId: "missing",
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke jwt auth of identity with more privileged role",
      notFoundMessage: "Failed to find identity"
    });

    // Assert
    await expect(refused).rejects.toMatchObject({ name: "EntityNotFoundError", message: "Failed to find identity" });
  });

  test("should refuse a parent org's identity invited into the actor's org", async () => {
    // Setup
    const { service, seed } = build();
    const identity = await seed({ orgId: "parent-org" });

    // Action
    const refused = service.assertCanManage({
      actor: buildActor(),
      identityId: identity.id,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add aws auth to identity with more privileged role"
    });

    // Assert
    await expect(refused).rejects.toThrow(
      new PermissionDeniedError({ message: "Sub organization not authorized to access this identity" })
    );
  });

  test("should refuse an actor without the action", async () => {
    // Setup
    const { service, seed } = build({ actorRules: [] });
    const identity = await seed();

    // Action
    const refused = service.assertCanManage({
      actor: buildActor(),
      identityId: identity.id,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke aws auth of identity with more privileged role"
    });

    // Assert
    await expect(refused).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should let only an instance admin manage an instance admin identity unless the guard is off", async () => {
    // Setup
    const identity = Identity.create({ name: "instance-admin", orgId: ORG_ID });
    const { service, seed } = build({ adminIdentityIds: [identity.id] });
    await seed({ identity });
    const input = {
      identityId: identity.id,
      action: OrgPermissionIdentityActions.CreateToken as const,
      baseMessage: "Failed to create token for identity with more privileged role"
    };

    // Action
    const refused = service.assertCanManage({ ...input, actor: buildActor() });
    const unguarded = service.assertCanManage({ ...input, actor: buildActor(), guardInstanceAdmin: false });
    const bySuperAdmin = service.assertCanManage({
      ...input,
      actor: buildActor({ principal: userPrincipal({ isSuperAdmin: true }) })
    });

    // Assert
    await expect(refused).rejects.toThrow(new PermissionDeniedError({ message: INSTANCE_ADMIN_REFUSAL }));
    await expect(unguarded).resolves.toMatchObject({ orgId: ORG_ID });
    await expect(bySuperAdmin).resolves.toMatchObject({ orgId: ORG_ID });
  });
  // Repointing auth or minting a credential lets the actor log in as the target, so on the legacy privilege system an
  // actor holding only the auth actions must not reach an identity that out-ranks it.
  test("should refuse an auth-only actor on the legacy privilege system when an org identity out-ranks it", async () => {
    // Setup
    const outranked = build({ actorRules: AUTH_EDITOR, targetRules: [ORG_ROLE_RULES.admin] });
    const dominated = build({ actorRules: AUTH_EDITOR, targetRules: [] });
    const target = await outranked.seed();
    const control = await dominated.seed();
    const input = {
      actor: buildActor({ shouldUseNewPrivilegeSystem: false }),
      action: OrgPermissionIdentityActions.EditAuth as const,
      baseMessage: "Failed to add token auth to identity with more privileged role"
    };

    // Action
    const refused = outranked.service.assertCanManage({ ...input, identityId: target.id });
    const allowed = dominated.service.assertCanManage({ ...input, identityId: control.id });

    // Assert
    await expect(refused).rejects.toThrow("more privileged role");
    await expect(refused).rejects.toHaveProperty("name", PERMISSION_BOUNDARY_ERROR_NAME);
    await expect(allowed).resolves.toMatchObject({ orgId: ORG_ID });
  });

  test("should refuse an auth-only actor on the legacy privilege system when a project identity out-ranks it", async () => {
    // Setup
    const outranked = build({ actorRules: AUTH_EDITOR, targetRules: [PROJECT_ROLE_RULES.admin] });
    const dominated = build({ actorRules: AUTH_EDITOR, targetRules: [] });
    const target = await outranked.seed({ projectId: PROJECT_ID });
    const control = await dominated.seed({ projectId: PROJECT_ID });
    const input = {
      actor: buildActor({ shouldUseNewPrivilegeSystem: false }),
      action: OrgPermissionIdentityActions.CreateToken as const,
      baseMessage: "Failed to create token for identity with more privileged role"
    };

    // Action
    const refused = outranked.service.assertCanManage({ ...input, identityId: target.id });
    const allowed = dominated.service.assertCanManage({ ...input, identityId: control.id });

    // Assert
    await expect(refused).rejects.toThrow("more privileged role");
    await expect(refused).rejects.toHaveProperty("name", PERMISSION_BOUNDARY_ERROR_NAME);
    await expect(allowed).resolves.toMatchObject({ orgId: ORG_ID });
    expect(outranked.projectPermissionService.getGrantPermissions).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT_ID })
    );
  });

  test("should let an auth-only actor manage an out-ranking identity on the new privilege system", async () => {
    // Setup
    const org = build({ actorRules: AUTH_EDITOR, targetRules: [ORG_ROLE_RULES.admin] });
    const project = build({ actorRules: AUTH_EDITOR, targetRules: [PROJECT_ROLE_RULES.admin] });
    const orgTarget = await org.seed();
    const projectTarget = await project.seed({ projectId: PROJECT_ID });
    const input = {
      actor: buildActor({ shouldUseNewPrivilegeSystem: true }),
      action: OrgPermissionIdentityActions.RevokeAuth as const,
      baseMessage: "Failed to revoke token auth of identity with more privileged role"
    };

    // Action
    const results = [
      org.service.assertCanManage({ ...input, identityId: orgTarget.id }),
      project.service.assertCanManage({ ...input, identityId: projectTarget.id })
    ];

    // Assert
    await expect(results[0]).resolves.toMatchObject({ orgId: ORG_ID });
    await expect(results[1]).resolves.toMatchObject({ orgId: ORG_ID });
  });
});

describe("AuthMethodAdminService.assertCanAccess", () => {
  test("should check a project identity against the project and an org identity against the org", async () => {
    // Setup
    const { service, seed, projectPermissionService } = build();
    const projectIdentity = await seed({ projectId: PROJECT_ID });
    const orgIdentity = await seed();

    // Action
    await service.assertCanAccess({
      actor: buildActor(),
      identityId: projectIdentity.id,
      action: OrgPermissionIdentityActions.Read
    });
    await service.assertCanAccess({
      actor: buildActor(),
      identityId: orgIdentity.id,
      action: OrgPermissionIdentityActions.Edit
    });

    // Assert
    expect(projectPermissionService.getProjectPermission).toHaveBeenCalledTimes(1);
    expect(projectPermissionService.getProjectPermission).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT_ID })
    );
  });

  test("should refuse an actor who cannot read the identity", async () => {
    // Setup
    const { service, seed } = build({ actorRules: [] });
    const identity = await seed();

    // Action
    const refused = service.assertCanAccess({
      actor: buildActor(),
      identityId: identity.id,
      action: OrgPermissionIdentityActions.Read
    });

    // Assert
    await expect(refused).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("AuthMethodAdminService.validatePolicy", () => {
  test("should check the TTL before the plan, so a TTL above max is the error even with refused IPs", async () => {
    // Setup
    const { service } = build({ ipAllowlisting: false });

    // Action
    const refused = service.validatePolicy({
      orgId: ORG_ID,
      trustedIps: [{ ipAddress: "10.0.0.0/8" }],
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: policy(7200, 3600)
    });

    // Assert
    await expect(refused).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Access token TTL cannot be greater than max TTL"
    });
  });

  test("should refuse a restricted IP list on a plan without IP allowlisting, naming the subject", async () => {
    // Setup
    const { service } = build({ ipAllowlisting: false });

    // Action
    const refused = service.validatePolicy({
      orgId: ORG_ID,
      trustedIps: [{ ipAddress: "10.0.0.0/8" }],
      trustedIpsSubject: TrustedIpsSubject.ServiceToken,
      policy: policy(60, 3600)
    });
    const wildcard = await service.validatePolicy({
      orgId: ORG_ID,
      trustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }],
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: policy(60, 3600)
    });

    // Assert
    await expect(refused).rejects.toMatchObject({
      message:
        "Failed to add IP access range to service token due to plan restriction. Upgrade plan to add IP access range."
    });
    expect(wildcard.toJSON()).toMatchObject({ accessTokenTTL: 60, accessTokenMaxTTL: 3600 });
  });

  test("should keep an existing policy's IPs when the update leaves them out", async () => {
    // Setup
    const { service } = build({ ipAllowlisting: true });
    const existing = await service.validatePolicy({
      orgId: ORG_ID,
      trustedIps: [{ ipAddress: "10.0.0.0/8" }],
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: policy(60, 3600)
    });

    // Action
    const updated = await service.validatePolicy({
      orgId: ORG_ID,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL: 120 },
      existing
    });

    // Assert
    expect(updated.toJSON()).toMatchObject({
      accessTokenTTL: 120,
      accessTokenMaxTTL: 3600,
      accessTokenTrustedIps: [{ ipAddress: "10.0.0.0", prefix: 8 }]
    });
  });
});

describe("AuthMethodAdminService.runChange", () => {
  test("should write and emit the change in one transaction and refresh the trusted IPs after commit", async () => {
    // Setup
    const { service, seed, stores, eventEmitterService, accessTokenService } = build();
    const identity = await seed();
    const tokenAuth = tokenAuthFactory.create(
      identity.id,
      await service.validatePolicy({ orgId: ORG_ID, trustedIpsSubject: TrustedIpsSubject.AccessToken, policy: {} })
    );

    // Action
    await service.runChange(
      {
        identity,
        orgId: ORG_ID,
        authMethod: IdentityAuthMethod.TOKEN_AUTH,
        change: IdentityAuthMethodChange.Added,
        actor: buildActor()
      },
      ({ stores: txStores }) => txStores.tokenAuthStore.insert(tokenAuth)
    );

    // Assert
    expect(await stores.tokenAuthStore.findByIdentityId(identity.id)).not.toBeNull();
    expect(eventEmitterService.emittedInTransaction).toHaveLength(1);
    expect(eventEmitterService.emittedInTransaction[0].events[0].data).toMatchObject({
      resourceId: identity.id,
      change: IdentityAuthMethodChange.Added
    });
    expect(accessTokenService.invalidatedTrustedIps).toEqual([
      { identityId: identity.id, authMethod: IdentityAuthMethod.TOKEN_AUTH }
    ]);
    expect(accessTokenService.revokedAuthMethods).toEqual([]);
  });

  test("should roll the write back when the event cannot be emitted", async () => {
    // Setup
    const { service, seed, stores, eventEmitterService, accessTokenService } = build();
    const identity = await seed();
    const tokenAuth = tokenAuthFactory.create(
      identity.id,
      await service.validatePolicy({ orgId: ORG_ID, trustedIpsSubject: TrustedIpsSubject.AccessToken, policy: {} })
    );
    vi.spyOn(eventEmitterService, "within").mockReturnValue({
      emit: async () => {
        throw new Error("outbox unavailable");
      }
    });

    // Action
    const failed = service.runChange(
      {
        identity,
        orgId: ORG_ID,
        authMethod: IdentityAuthMethod.TOKEN_AUTH,
        change: IdentityAuthMethodChange.Added,
        actor: buildActor()
      },
      ({ stores: txStores }) => txStores.tokenAuthStore.insert(tokenAuth)
    );

    // Assert
    await expect(failed).rejects.toThrow("outbox unavailable");
    expect(await stores.tokenAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(accessTokenService.invalidatedTrustedIps).toEqual([]);
  });

  test("should delete the method's token rows and write its revocation marker in the removal's transaction", async () => {
    // Setup
    const { service, seed, stores, accessTokenService } = build();
    const identity = await seed();
    const token = AccessToken.issue({
      identityId: identity.id,
      authMethod: IdentityAuthMethod.TOKEN_AUTH,
      subOrganizationId: null,
      accessTokenTTL: 3600,
      accessTokenMaxTTL: 3600,
      accessTokenNumUsesLimit: 0,
      accessTokenPeriod: 0,
      name: "ci",
      clientSecretId: undefined
    });
    await stores.accessTokenStore.insert(token);
    const within = vi.spyOn(accessTokenService, "within");
    let writeTx: unknown;

    // Action
    await service.runChange(
      {
        identity,
        orgId: ORG_ID,
        authMethod: IdentityAuthMethod.TOKEN_AUTH,
        change: IdentityAuthMethodChange.Removed,
        actor: buildActor()
      },
      async ({ tx }) => {
        writeTx = tx;
        return null;
      }
    );

    // Assert
    expect(await stores.accessTokenStore.findById(token.id)).toBeNull();
    expect(within).toHaveBeenCalledWith(writeTx);
    expect(accessTokenService.revokedAuthMethods).toEqual([
      { identityId: identity.id, authMethod: IdentityAuthMethod.TOKEN_AUTH }
    ]);
    expect(accessTokenService.bumpedVersions).toEqual([identity.id]);
    expect(accessTokenService.invalidatedTrustedIps).toEqual([
      { identityId: identity.id, authMethod: IdentityAuthMethod.TOKEN_AUTH }
    ]);
  });

  test("should bump no revocation version when the removal rolls back", async () => {
    // Setup
    const { service, seed, eventEmitterService, accessTokenService } = build();
    const identity = await seed();
    vi.spyOn(eventEmitterService, "within").mockReturnValue({
      emit: async () => {
        throw new Error("outbox unavailable");
      }
    });

    // Action
    const failed = service.runChange(
      {
        identity,
        orgId: ORG_ID,
        authMethod: IdentityAuthMethod.TOKEN_AUTH,
        change: IdentityAuthMethodChange.Removed,
        actor: buildActor()
      },
      async () => null
    );

    // Assert
    await expect(failed).rejects.toThrow("outbox unavailable");
    expect(accessTokenService.bumpedVersions).toEqual([]);
    expect(accessTokenService.invalidatedTrustedIps).toEqual([]);
  });

  test("should name the credential from what the write returned", async () => {
    // Setup
    const { service, seed, eventEmitterService } = build();
    const identity = await seed();

    // Action
    await service.runChange<{ id: string }>(
      {
        identity,
        orgId: ORG_ID,
        authMethod: IdentityAuthMethod.TOKEN_AUTH,
        change: IdentityAuthMethodChange.CredentialAdded,
        actor: buildActor(),
        credential: (written) => ({ id: written.id, name: "deploy" })
      },
      async () => ({ id: "token-1" })
    );

    // Assert
    expect(eventEmitterService.emitted[0].data).toMatchObject({ credentialId: "token-1", credentialName: "deploy" });
  });
});
