import { describe, expect, test, vi } from "vitest";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { PERMISSION_BOUNDARY_ERROR_NAME } from "@app/domains/lib/errors";
import { Meter } from "@app/domains/platform/license/ce/module";
import { OrgPermissionIdentityActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { identityPrincipal, userPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { IDENTITY_AUTHENTICATION_RESOURCE_TYPE } from "../../models/identity-events";
import { IDENTITY_DISABLED_SCOPE } from "../../models/revocation-marker";
import { buildActor, buildIdentityServices, ORG_ID } from "../../testing/identity-services-fixture";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const PARENT_ORG_ID = "parent-org";
const INSTANCE_ADMIN_REFUSAL =
  "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges";
const UNSAFE_NAME_REFUSAL = "Value cannot contain control, escape, bidirectional or zero-width characters";
const LEGACY_NAME = `ci${String.fromCharCode(0xad)}bot`;

// Exactly what the guards demand, so the privilege boundary, not the plain check, is what refuses.
const IDENTITY_EDITOR = [
  {
    action: [
      OrgPermissionIdentityActions.Read,
      OrgPermissionIdentityActions.Edit,
      OrgPermissionIdentityActions.Delete,
      OrgPermissionIdentityActions.GrantPrivileges
    ],
    subject: OrgPermissionSubjects.Identity
  }
];

const legacyActor = () => buildActor({ shouldUseNewPrivilegeSystem: false });

describe("IdentityService.deleteOwnedOrgIdentity", () => {
  test("deletes the identity, refusing its tokens and reaping its alerts in the delete's transaction", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity();

    const deleted = await services.identityService.deleteOwnedOrgIdentity({
      actor: buildActor(),
      identityId: identity.id
    });

    expect(deleted).toMatchObject({ id: identity.id, orgId: ORG_ID });
    expect(await services.identityStore.findById(identity.id)).toBeNull();
    expect(services.revocationsFor(identity.id)).toHaveLength(1);
    // alerts.resourceId has no foreign key and the identity can be watched from a sub-org, so the reap is unscoped.
    const [reaped, ...more] = services.alertLifecycleService.deletedForDeletedResource;
    expect(more).toHaveLength(0);
    expect(reaped).toMatchObject({ resourceType: IDENTITY_AUTHENTICATION_RESOURCE_TYPE, resourceId: identity.id });
    expect(reaped.transaction).not.toBeNull();
    expect(services.bumpRevocationVersion).toHaveBeenCalledWith(identity.id);
    expect(services.usageMeteringService.emitted).toEqual([]);
    expect(services.usageMeteringService.emittedAll).toEqual([ORG_ID]);
  });

  test("a failed alert reap rolls the revocation and the row delete back with it", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity();
    vi.spyOn(services.alertLifecycleService, "within").mockReturnValue({
      deleteAlertsForDeletedResource: async () => {
        throw new Error("alert store unavailable");
      }
    } as never);

    await expect(
      services.identityService.deleteOwnedOrgIdentity({ actor: buildActor(), identityId: identity.id })
    ).rejects.toThrow("alert store unavailable");

    expect(await services.identityStore.findById(identity.id)).not.toBeNull();
    expect(services.revocationsFor(identity.id)).toHaveLength(0);
    expect(services.bumpRevocationVersion).not.toHaveBeenCalled();
  });

  test("delete protection stops the delete before anything is reaped", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ hasDeleteProtection: true });

    await expect(
      services.identityService.deleteOwnedOrgIdentity({ actor: buildActor(), identityId: identity.id })
    ).rejects.toThrow("Identity has delete protection");

    expect(await services.identityStore.findById(identity.id)).not.toBeNull();
    expect(services.alertLifecycleService.deletedForDeletedResource).toHaveLength(0);
  });

  test("an identity with no membership in the actor's org is not found", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ memberOf: null });

    await expect(
      services.identityService.deleteOwnedOrgIdentity({ actor: buildActor(), identityId: identity.id })
    ).rejects.toThrow(`Failed to find identity with id ${identity.id}`);
  });

  test("a parent org's identity is refused: the legacy delete removes it from the org instead", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ orgId: PARENT_ORG_ID });

    await expect(
      services.identityService.deleteOwnedOrgIdentity({ actor: buildActor(), identityId: identity.id })
    ).rejects.toThrow("Identity is not owned by this organization");
    expect(await services.identityStore.findById(identity.id)).not.toBeNull();
  });

  test("on the legacy privilege system, a weaker actor cannot delete an Admin identity", async () => {
    const services = buildIdentityServices({ actorRules: IDENTITY_EDITOR });
    const identity = await services.seedIdentity({ orgRole: OrgMembershipRole.Admin });

    await expect(
      services.identityService.deleteOwnedOrgIdentity({ actor: legacyActor(), identityId: identity.id })
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    expect(await services.identityStore.findById(identity.id)).not.toBeNull();
  });

  test("an instance admin identity is deleted only by an instance admin", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity();
    const reseeded = buildIdentityServices({ adminIdentityIds: [identity.id] });
    await reseeded.identityStore.insert(identity);
    await reseeded.membershipService.access.seed.membership({
      scope: AccessScope.Organization,
      orgId: ORG_ID,
      actor: { identityId: identity.id },
      roles: [{ role: OrgMembershipRole.NoAccess }]
    });

    await expect(
      reseeded.identityService.deleteOwnedOrgIdentity({ actor: buildActor(), identityId: identity.id })
    ).rejects.toThrow(INSTANCE_ADMIN_REFUSAL);
    expect(reseeded.alertLifecycleService.deletedForDeletedResource).toHaveLength(0);

    await reseeded.identityService.deleteOwnedOrgIdentity({
      actor: buildActor({ principal: userPrincipal({ isSuperAdmin: true }) }),
      identityId: identity.id
    });
    expect(await reseeded.identityStore.findById(identity.id)).toBeNull();
  });
});

describe("IdentityService.createOrgIdentityMembership", () => {
  const create = (services: ReturnType<typeof buildIdentityServices>, role: string, actor = buildActor()) =>
    services.identityService.createOrgIdentityMembership({
      actor,
      orgId: ORG_ID,
      name: "deployer",
      role,
      hasDeleteProtection: true,
      metadata: [{ key: "team", value: "infra" }]
    });

  test("creates the identity with the requested org role and its metadata", async () => {
    const services = buildIdentityServices();

    const created = await create(services, OrgMembershipRole.Member);

    expect(created).toMatchObject({ name: "deployer", orgId: ORG_ID, hasDeleteProtection: true, authMethods: [] });
    expect(created.metadata).toEqual([expect.objectContaining({ key: "team", value: "infra" })]);
    const membership = await services.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: ORG_ID },
      Actor.identity(created.id)
    );
    expect(membership?.boundedRoleSlugs()).toEqual([OrgMembershipRole.Member]);
    expect(services.usageMeteringService.emitted).toEqual([[ORG_ID, Meter.Identities]]);
  });

  test("a custom role needs a plan with RBAC", async () => {
    const services = buildIdentityServices();
    services.licenseService.setPlan(ORG_ID, { rbac: false });

    await expect(create(services, "release-manager")).rejects.toThrow("plan RBAC restriction");
  });

  test("on the legacy privilege system, an actor cannot create an identity holding more than it may grant", async () => {
    const services = buildIdentityServices({
      actorRules: [
        {
          action: [OrgPermissionIdentityActions.Create, OrgPermissionIdentityActions.GrantPrivileges],
          subject: OrgPermissionSubjects.Identity
        }
      ]
    });

    await expect(create(services, OrgMembershipRole.Admin, legacyActor())).rejects.toMatchObject({
      name: PERMISSION_BOUNDARY_ERROR_NAME
    });
  });

  test("the identity limit is counted under the seat lock, and nothing is written past it", async () => {
    const services = buildIdentityServices();
    services.licenseService.setPlan(ORG_ID, { identityLimit: 1 });
    services.organizationsService.countBillableOrgActors = async () => ({ users: 0, identities: 1 });
    const within = vi.spyOn(services.organizationsService, "within");

    await expect(create(services, OrgMembershipRole.NoAccess)).rejects.toThrow("identity limit reached");

    expect(within).toHaveBeenCalledWith(expect.anything());
    expect(services.identityStore.snapshot()).toEqual(buildIdentityServices().identityStore.snapshot());
    expect(services.usageMeteringService.emitted).toHaveLength(0);
  });
});

describe("IdentityService.updateOrgIdentityMembership", () => {
  test("should check link-identity before changing a linked identity's role, and change nothing when refused", async () => {
    // Setup
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ orgId: PARENT_ORG_ID });
    services.orgIdentityMembershipService.assertCanManageIdentity.mockRejectedValueOnce(
      new Error("You are not allowed to link-identity on sub-organization")
    );
    const actor = buildActor();

    // Action
    const result = services.identityService.updateOrgIdentityMembership({
      actor,
      identityId: identity.id,
      role: OrgMembershipRole.Member
    });

    // Assert
    await expect(result).rejects.toThrow("You are not allowed to link-identity on sub-organization");
    expect(services.orgIdentityMembershipService.assertCanManageIdentity).toHaveBeenCalledWith({
      actor,
      identityOrgId: PARENT_ORG_ID
    });
    const membership = await services.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: ORG_ID },
      Actor.identity(identity.id)
    );
    expect(membership?.boundedRoleSlugs()).not.toContain(OrgMembershipRole.Member);
  });

  test("should not check link-identity when the update changes no role", async () => {
    // Setup
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ orgId: PARENT_ORG_ID });

    // Action
    await services.identityService.updateOrgIdentityMembership({
      actor: buildActor(),
      identityId: identity.id,
      hasDeleteProtection: true
    });

    // Assert
    expect(services.orgIdentityMembershipService.assertCanManageIdentity).not.toHaveBeenCalled();
  });

  test("an unchanged name is let through even if it predates the log-safe rule", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ name: LEGACY_NAME });

    const updated = await services.identityService.updateOrgIdentityMembership({
      actor: buildActor(),
      identityId: identity.id,
      name: LEGACY_NAME,
      hasDeleteProtection: true
    });

    expect(updated).toMatchObject({ name: LEGACY_NAME, hasDeleteProtection: true, orgId: ORG_ID });
  });

  test("a rename to an unsafe name is refused", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity();

    await expect(
      services.identityService.updateOrgIdentityMembership({
        actor: buildActor(),
        identityId: identity.id,
        name: LEGACY_NAME
      })
    ).rejects.toThrow(UNSAFE_NAME_REFUSAL);
  });

  test("an empty name or `hasDeleteProtection: false` on its own changes nothing, as the v1 API always did", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ hasDeleteProtection: true });

    await services.identityService.updateOrgIdentityMembership({
      actor: buildActor(),
      identityId: identity.id,
      name: "",
      hasDeleteProtection: false
    });

    expect((await services.identityStore.findById(identity.id))?.toJSON()).toMatchObject({
      name: "ci-bot",
      hasDeleteProtection: true
    });
  });

  test("a parent org's identity gets only its role here, never a rename", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ orgId: PARENT_ORG_ID });

    const updated = await services.identityService.updateOrgIdentityMembership({
      actor: buildActor(),
      identityId: identity.id,
      name: "renamed",
      role: OrgMembershipRole.Member
    });

    expect(updated.name).toBe("ci-bot");
    const membership = await services.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: ORG_ID },
      Actor.identity(identity.id)
    );
    expect(membership?.boundedRoleSlugs()).toEqual([OrgMembershipRole.Member]);
  });

  test("on the legacy privilege system, a weaker actor cannot strip an Admin identity to no-access", async () => {
    const services = buildIdentityServices({ actorRules: IDENTITY_EDITOR });
    const identity = await services.seedIdentity({ orgRole: OrgMembershipRole.Admin });

    await expect(
      services.identityService.updateOrgIdentityMembership({
        actor: legacyActor(),
        identityId: identity.id,
        role: OrgMembershipRole.NoAccess
      })
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });

    const membership = await services.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: ORG_ID },
      Actor.identity(identity.id)
    );
    expect(membership?.boundedRoleSlugs()).toEqual([OrgMembershipRole.Admin]);
  });

  test("assigning a role the actor may grant is still bounded by what the identity holds", async () => {
    const services = buildIdentityServices({ actorRules: IDENTITY_EDITOR });
    const identity = await services.seedIdentity({ orgRole: OrgMembershipRole.Admin });

    await expect(
      services.identityService.updateOrgIdentityMembership({
        actor: legacyActor(),
        identityId: identity.id,
        role: OrgMembershipRole.Member
      })
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
  });

  test("nothing outranks the actor, so an ordinary no-access identity is let through", async () => {
    const services = buildIdentityServices({ actorRules: IDENTITY_EDITOR });
    const identity = await services.seedIdentity({ orgRole: OrgMembershipRole.NoAccess });

    await expect(
      services.identityService.updateOrgIdentityMembership({
        actor: legacyActor(),
        identityId: identity.id,
        role: OrgMembershipRole.NoAccess
      })
    ).resolves.toBeDefined();
  });
});

describe("IdentityService v2 org identities", () => {
  const V2_PROTECTED = "Cannot delete identity while delete protection is enabled";

  test("delete protection stops the delete before anything is reaped", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ hasDeleteProtection: true });

    await expect(
      services.identityService.deleteOrgIdentity({ actor: buildActor(), identityId: identity.id })
    ).rejects.toThrow(V2_PROTECTED);
    expect(services.alertLifecycleService.deletedForDeletedResource).toHaveLength(0);
  });

  test("an identity outside the actor's org is not found, and nothing is reaped", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ orgId: PARENT_ORG_ID });

    await expect(
      services.identityService.deleteOrgIdentity({ actor: buildActor(), identityId: identity.id })
    ).rejects.toThrow(`Identity with id ${identity.id} not found`);
    expect(services.alertLifecycleService.deletedForDeletedResource).toHaveLength(0);
  });

  test("a project identity is not found on the org surface", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ projectId: "project-1" });

    await expect(
      services.identityService.updateOrgIdentity({ actor: buildActor(), identityId: identity.id, name: "renamed" })
    ).rejects.toThrow(`Identity with id ${identity.id} not found`);
  });

  test("an instance admin identity is refused for delete and update, and allowed for an instance admin actor", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity();
    const guarded = buildIdentityServices({ adminIdentityIds: [identity.id] });
    await guarded.identityStore.insert(identity);

    await expect(
      guarded.identityService.deleteOrgIdentity({ actor: buildActor(), identityId: identity.id })
    ).rejects.toThrow(INSTANCE_ADMIN_REFUSAL);
    await expect(
      guarded.identityService.updateOrgIdentity({ actor: buildActor(), identityId: identity.id, name: "renamed" })
    ).rejects.toThrow(INSTANCE_ADMIN_REFUSAL);
    expect(guarded.alertLifecycleService.deletedForDeletedResource).toHaveLength(0);

    await guarded.identityService.deleteOrgIdentity({
      actor: buildActor({ principal: identityPrincipal({ isInstanceAdmin: true }) }),
      identityId: identity.id
    });
    expect(await guarded.identityStore.findById(identity.id)).toBeNull();
  });

  test("an out-of-scope instance admin identity is not found, not refused as privileged", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ orgId: PARENT_ORG_ID });
    const guarded = buildIdentityServices({ adminIdentityIds: [identity.id] });
    await guarded.identityStore.insert(identity);

    await expect(
      guarded.identityService.deleteOrgIdentity({ actor: buildActor(), identityId: identity.id })
    ).rejects.toThrow(`Identity with id ${identity.id} not found`);
    await expect(
      guarded.identityService.updateOrgIdentity({ actor: buildActor(), identityId: identity.id, name: "renamed" })
    ).rejects.toThrow(`Identity with id ${identity.id} not found`);
  });

  test("`hasDeleteProtection: false` is a real change on v2, and a safe rename goes through", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ hasDeleteProtection: true });

    const updated = await services.identityService.updateOrgIdentity({
      actor: buildActor(),
      identityId: identity.id,
      name: "ci-bot-2",
      hasDeleteProtection: false
    });

    expect(updated).toMatchObject({ name: "ci-bot-2", hasDeleteProtection: false });
    await expect(
      services.identityService.updateOrgIdentity({ actor: buildActor(), identityId: identity.id, name: LEGACY_NAME })
    ).rejects.toThrow(UNSAFE_NAME_REFUSAL);
  });

  test("create can start an identity disabled", async () => {
    const services = buildIdentityServices();

    const created = await services.identityService.createOrgIdentity({
      actor: buildActor(),
      name: "paused",
      hasDeleteProtection: false,
      isDisabled: true
    });

    expect((await services.identityStore.findById(created.id))?.isDisabled).toBe(true);
  });

  test("the delete is bounded by the identity's org roles on the legacy system only", async () => {
    const deleter = [
      {
        action: [OrgPermissionIdentityActions.Read, OrgPermissionIdentityActions.Delete],
        subject: OrgPermissionSubjects.Identity
      }
    ];
    const legacy = buildIdentityServices({ actorRules: deleter });
    const admin = await legacy.seedIdentity({ orgRole: OrgMembershipRole.Admin });
    await expect(
      legacy.identityService.deleteOrgIdentity({ actor: legacyActor(), identityId: admin.id })
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });

    const noAccess = await legacy.seedIdentity({ orgRole: OrgMembershipRole.NoAccess });
    await expect(
      legacy.identityService.deleteOrgIdentity({ actor: legacyActor(), identityId: noAccess.id })
    ).resolves.toMatchObject({ id: noAccess.id });

    // The new system keys on the action, so holding identity:delete is enough.
    const current = buildIdentityServices({ actorRules: deleter });
    const otherAdmin = await current.seedIdentity({ orgRole: OrgMembershipRole.Admin });
    await expect(
      current.identityService.deleteOrgIdentity({ actor: buildActor(), identityId: otherAdmin.id })
    ).resolves.toMatchObject({ id: otherAdmin.id });
  });

  test("create adds the identity with a no-access org membership and its metadata", async () => {
    const services = buildIdentityServices();

    const created = await services.identityService.createOrgIdentity({
      actor: buildActor(),
      name: "deployer",
      hasDeleteProtection: false,
      metadata: [{ key: "team", value: "platform" }]
    });

    expect(created).toMatchObject({ name: "deployer", orgId: ORG_ID, projectId: null, authMethods: [] });
    expect(created.metadata).toEqual([expect.objectContaining({ key: "team", value: "platform" })]);
    const membership = await services.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: ORG_ID },
      Actor.identity(created.id)
    );
    expect(membership?.holdsPermanently(OrgMembershipRole.NoAccess)).toBe(true);
    expect(services.usageMeteringService.emitted).toEqual([[ORG_ID, Meter.Identities]]);
  });
});

describe("IdentityService.findByIds", () => {
  test("should return the identities that exist and leave out unknown ids", async () => {
    // Setup
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ name: "deployer" });

    // Action
    const found = await services.identityService.findByIds([identity.id, "00000000-0000-4000-8000-000000000000"]);

    // Assert
    expect(found.map((row) => row.toJSON())).toEqual([{ ...identity.toJSON(), version: expect.any(String) as string }]);
  });
});

describe("IdentityService.searchByName", () => {
  test("should page the identities whose name matches, with the total", async () => {
    // Setup
    const services = buildIdentityServices();
    await services.seedIdentity({ name: "build-b" });
    await services.seedIdentity({ name: "build-a" });
    await services.seedIdentity({ name: "deployer" });

    // Action
    const page = await services.identityService.searchByName({ searchTerm: "BUILD", limit: 1, offset: 0 });

    // Assert
    expect(page.identities.map((identity) => identity.name)).toEqual(["build-a"]);
    expect(page.total).toBe(2);
  });
});

describe("IdentityService.within", () => {
  test("should find an identity written earlier in the caller's transaction", async () => {
    // Setup
    const services = buildIdentityServices();

    // Action
    const found = await services.transactionRunner.run(async ({ tx }) => {
      const created = await services.identityService.within(tx).createIdentity({ name: "template-bot", orgId: ORG_ID });
      return services.identityService.within(tx).findById(created.id);
    });

    // Assert
    expect(found?.name).toBe("template-bot");
  });

  test("createIdentity writes the identity row in the caller's transaction", async () => {
    const services = buildIdentityServices();

    const created = await services.transactionRunner.run(async ({ tx }) =>
      services.identityService.within(tx).createIdentity({ name: "template-bot", orgId: ORG_ID, projectId: "p-1" })
    );

    expect((await services.identityStore.findById(created.id))?.toJSON()).toMatchObject({
      name: "template-bot",
      projectId: "p-1"
    });
  });

  test("createIdentity rolls back with the caller's transaction", async () => {
    const services = buildIdentityServices();
    let createdId = "";

    await expect(
      services.transactionRunner.run(async ({ tx }) => {
        createdId = (await services.identityService.within(tx).createIdentity({ name: "template-bot", orgId: ORG_ID }))
          .id;
        throw new Error("project create failed");
      })
    ).rejects.toThrow("project create failed");

    expect(await services.identityStore.findById(createdId)).toBeNull();
  });

  test("createProjectIdentity adds the identity to the org with no access and to the project with its roles", async () => {
    const services = buildIdentityServices();

    const created = await services.transactionRunner.run(async ({ tx }) =>
      services.identityService.within(tx).createProjectIdentity({
        orgId: ORG_ID,
        projectId: "p-1",
        projectType: "secret-manager",
        name: "template-bot",
        roles: [{ role: "viewer", isTemporary: false }],
        customRoleIds: new Map(),
        plan: await services.licenseService.getPlan(ORG_ID)
      })
    );

    expect((await services.identityStore.findById(created.id))?.toJSON()).toMatchObject({ projectId: "p-1" });
    const orgMembership = await services.membershipService.getMember(
      { scope: AccessScope.Organization, orgId: ORG_ID },
      Actor.identity(created.id)
    );
    expect(orgMembership?.activeRoles().map((role) => role.role)).toEqual([OrgMembershipRole.NoAccess]);
    const projectMembership = await services.membershipService.getMember(
      { scope: AccessScope.Project, orgId: ORG_ID, projectId: "p-1" },
      Actor.identity(created.id)
    );
    expect(projectMembership?.boundedRoleSlugs()).toEqual(["viewer"]);
  });

  test("createProjectIdentity rolls back with the caller's transaction", async () => {
    const services = buildIdentityServices();
    let createdId = "";

    await expect(
      services.transactionRunner.run(async ({ tx }) => {
        createdId = (
          await services.identityService.within(tx).createProjectIdentity({
            orgId: ORG_ID,
            projectId: "p-1",
            projectType: "secret-manager",
            name: "template-bot",
            roles: [{ role: "viewer", isTemporary: false }],
            customRoleIds: new Map(),
            plan: await services.licenseService.getPlan(ORG_ID)
          })
        ).id;
        throw new Error("project create failed");
      })
    ).rejects.toThrow("project create failed");

    expect(await services.identityStore.findById(createdId)).toBeNull();
  });

  test("createProjectIdentity skips the identity limit in a project type that doesn't count toward seats", async () => {
    const services = buildIdentityServices();
    services.licenseService.setPlan(ORG_ID, { identityLimit: 1 });
    services.organizationsService.countBillableOrgActors = async () => ({ users: 0, identities: 1 });
    const plan = await services.licenseService.getPlan(ORG_ID);

    const created = await services.transactionRunner.run(async ({ tx }) =>
      services.identityService.within(tx).createProjectIdentity({
        orgId: ORG_ID,
        projectId: "p-1",
        projectType: "secret-scanning",
        name: "template-bot",
        roles: [{ role: "viewer", isTemporary: false }],
        customRoleIds: new Map(),
        plan
      })
    );

    expect(await services.identityStore.findById(created.id)).not.toBeNull();
  });

  test("createProjectIdentity is refused past the identity limit, and writes nothing", async () => {
    const services = buildIdentityServices();
    services.licenseService.setPlan(ORG_ID, { identityLimit: 1 });
    services.organizationsService.countBillableOrgActors = async () => ({ users: 0, identities: 1 });
    const plan = await services.licenseService.getPlan(ORG_ID);

    await expect(
      services.transactionRunner.run(async ({ tx }) =>
        services.identityService.within(tx).createProjectIdentity({
          orgId: ORG_ID,
          projectId: "p-1",
          projectType: "secret-manager",
          name: "template-bot",
          roles: [{ role: "viewer", isTemporary: false }],
          customRoleIds: new Map(),
          plan
        })
      )
    ).rejects.toThrow("identity limit reached");

    expect(services.identityStore.snapshot()).toEqual(buildIdentityServices().identityStore.snapshot());
  });
});

describe("IdentityService.setOrgIdentityDisabled", () => {
  test("disables an owned identity with a marker that refuses its tokens, and enables it again", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity();

    const disabled = await services.identityService.setOrgIdentityDisabled({
      actor: buildActor(),
      identityId: identity.id,
      isDisabled: true
    });
    const markersWhileDisabled = services.revocationsFor(identity.id);
    const enabled = await services.identityService.setOrgIdentityDisabled({
      actor: buildActor(),
      identityId: identity.id,
      isDisabled: false
    });

    expect([disabled.isDisabled, enabled.isDisabled]).toEqual([true, false]);
    expect(markersWhileDisabled).toMatchObject([{ scope: IDENTITY_DISABLED_SCOPE }]);
    expect(services.revocationsFor(identity.id)).toEqual([]);
    expect(services.bumpRevocationVersion.mock.calls).toEqual([[identity.id], [identity.id]]);
  });

  test("setting the state an identity already has changes nothing and rechecks no token", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ isDisabled: true });

    const updated = await services.identityService.setOrgIdentityDisabled({
      actor: buildActor(),
      identityId: identity.id,
      isDisabled: true
    });

    expect(updated.isDisabled).toBe(true);
    expect(services.bumpRevocationVersion).not.toHaveBeenCalled();
  });

  test("a parent org's identity is disabled only from the org that owns it", async () => {
    const services = buildIdentityServices();
    const identity = await services.seedIdentity({ orgId: PARENT_ORG_ID });

    await expect(
      services.identityService.setOrgIdentityDisabled({
        actor: buildActor(),
        identityId: identity.id,
        isDisabled: true
      })
    ).rejects.toThrow(
      "Machine identity 'ci-bot' belongs to another organization. Only the organization that owns it can disable or enable it."
    );

    expect((await services.identityStore.findById(identity.id))?.isDisabled).toBe(false);
    expect(services.bumpRevocationVersion).not.toHaveBeenCalled();
  });

  test("an identity can't disable itself, even an instance admin, but can disable another identity", async () => {
    const services = buildIdentityServices();
    const self = await services.seedIdentity();
    const other = await services.seedIdentity({ name: "other-bot" });
    const actor = () => buildActor({ principal: identityPrincipal({ id: self.id, isInstanceAdmin: true }) });

    await expect(
      services.identityService.setOrgIdentityDisabled({ actor: actor(), identityId: self.id, isDisabled: true })
    ).rejects.toThrow("A machine identity can't disable itself. Ask an admin or another identity to disable it.");
    expect((await services.identityStore.findById(self.id))?.isDisabled).toBe(false);
    expect(services.revocationsFor(self.id)).toEqual([]);

    await expect(
      services.identityService.setOrgIdentityDisabled({ actor: actor(), identityId: other.id, isDisabled: true })
    ).resolves.toMatchObject({ isDisabled: true });
  });

  test("disabling is bounded by the identity's org roles on the legacy system only", async () => {
    const legacy = buildIdentityServices({ actorRules: IDENTITY_EDITOR });
    const admin = await legacy.seedIdentity({ orgRole: OrgMembershipRole.Admin });
    await expect(
      legacy.identityService.setOrgIdentityDisabled({ actor: legacyActor(), identityId: admin.id, isDisabled: true })
    ).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    expect((await legacy.identityStore.findById(admin.id))?.isDisabled).toBe(false);

    const current = buildIdentityServices({ actorRules: IDENTITY_EDITOR });
    const otherAdmin = await current.seedIdentity({ orgRole: OrgMembershipRole.Admin });
    await expect(
      current.identityService.setOrgIdentityDisabled({
        actor: buildActor(),
        identityId: otherAdmin.id,
        isDisabled: true
      })
    ).resolves.toMatchObject({ isDisabled: true });
  });
});
