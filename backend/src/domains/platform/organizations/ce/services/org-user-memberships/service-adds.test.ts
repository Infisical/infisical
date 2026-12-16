import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { SeatUsage } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { enterprisePlan } from "@app/domains/platform/license/ce/testing/test-features";

import { OrgPermissionMemberActions, OrgPermissionSubjects } from "../../models/permissions/org-permission-set";
import { actorContext, actorOrg, userPrincipal } from "../../testing/actor-context-fixture";
import { buildOrganizations } from "../../testing/build-organizations";

const arrange = async ({ actorRole = OrgMembershipRole.Admin }: { actorRole?: string } = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const { organizationStore, organizationLocks, machineIdentitySeats, orgUserMembershipService } = buildOrganizations({
    ...accessControl,
    licenseService
  });
  const root = actorOrg({ shouldUseNewPrivilegeSystem: true });
  const subOrg = actorOrg({ rootOrgId: root.id, parentOrgId: root.id, shouldUseNewPrivilegeSystem: true });
  organizationStore.add(root);
  organizationStore.add(subOrg);
  const actorId = randomUUID();
  const addUser = async (orgId: string, role: string, userId = randomUUID()) => {
    await accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      roles: [{ role }]
    });
    return userId;
  };
  await addUser(root.id, actorRole, actorId);
  await addUser(subOrg.id, actorRole, actorId);
  const principal = userPrincipal({ id: actorId });
  const memberOf = (orgId: string, userId: string) =>
    accessControl.membershipService.getMember({ scope: AccessScope.Organization, orgId }, Actor.user(userId));
  return {
    ...accessControl,
    service: orgUserMembershipService!,
    organizationStore,
    organizationLocks,
    machineIdentitySeats,
    licenseService,
    root,
    subOrg,
    actorId,
    addUser,
    memberOf,
    inRoot: () => actorContext({ principal, org: root }),
    inSubOrg: () => actorContext({ principal, org: subOrg })
  };
};

const noCheck = async () => {};

describe("OrgUserMembershipService.authorizeUserAdd", () => {
  test("should refuse an actor who may not add members before checking the invitees", async () => {
    // Setup
    const { service, inRoot } = await arrange({ actorRole: OrgMembershipRole.NoAccess });
    const assertInvitees = vi.fn(noCheck);

    // Action
    const result = service.authorizeUserAdd({
      actor: inRoot(),
      role: OrgMembershipRole.Member,
      newMembers: [],
      newUserEmails: ["new@example.com"],
      assertInvitees
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(assertInvitees).not.toHaveBeenCalled();
  });

  test("should refuse once the plan's seats are full, before checking the invitees", async () => {
    // Setup
    const { service, inRoot, root, licenseService } = await arrange();
    licenseService.setPlan(root.id, { identityLimit: 1 });
    licenseService.getSeatUsage = async () => SeatUsage.create({ membersUsed: 1, identitiesUsed: 1 });
    const assertInvitees = vi.fn(noCheck);

    // Action
    const result = service.authorizeUserAdd({
      actor: inRoot(),
      role: OrgMembershipRole.Member,
      newMembers: [],
      newUserEmails: ["new@example.com"],
      assertInvitees
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        name: "InviteUser",
        message: "Failed to invite member due to member limit reached. Upgrade plan to invite more members."
      })
    );
    expect(assertInvitees).not.toHaveBeenCalled();
  });

  test("should pass on the invitee check's refusal before checking the root org's members", async () => {
    // Setup
    const { service, inSubOrg } = await arrange();
    const refusal = new PermissionDeniedError({ message: "not on a verified domain" });

    // Action
    const result = service.authorizeUserAdd({
      actor: inSubOrg(),
      role: OrgMembershipRole.Member,
      newMembers: [],
      newUserEmails: ["outsider@example.com"],
      assertInvitees: async () => {
        throw refusal;
      }
    });

    // Assert
    await expect(result).rejects.toBe(refusal);
  });

  test("should refuse a sub-org invitee who isn't a member of the root org, naming every such address", async () => {
    // Setup
    const { service, inSubOrg, root, addUser } = await arrange();
    const inRootOrg = await addUser(root.id, OrgMembershipRole.Member);
    const outsider = randomUUID();

    // Action
    const result = service.authorizeUserAdd({
      actor: inSubOrg(),
      role: OrgMembershipRole.Member,
      newMembers: [
        { id: inRootOrg, email: "root@example.com" },
        { id: outsider, email: "outsider@example.com" }
      ],
      newUserEmails: ["new@example.com"],
      assertInvitees: noCheck
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Users with email outsider@example.com,new@example.com  doesn't have membership in root organization"
      })
    );
  });

  test("should allow a sub-org invitee who is a member of the root org", async () => {
    // Setup
    const { service, inSubOrg, root, subOrg, addUser } = await arrange();
    const inRootOrg = await addUser(root.id, OrgMembershipRole.Member);

    // Action
    const addition = await service.authorizeUserAdd({
      actor: inSubOrg(),
      role: OrgMembershipRole.Member,
      newMembers: [{ id: inRootOrg, email: "root@example.com" }],
      newUserEmails: [],
      assertInvitees: noCheck
    });

    // Assert
    expect(addition.orgId).toBe(subOrg.id);
    expect(addition.roles).toEqual([{ role: OrgMembershipRole.Member, isTemporary: false }]);
  });

  test("should refuse a custom role off the RBAC plan", async () => {
    // Setup
    const { service, inRoot, root, seed } = await arrange();
    await seed.role({ owner: { orgId: root.id }, slug: "auditor" });

    // Action
    const result = service.authorizeUserAdd({
      actor: inRoot(),
      role: "auditor",
      newMembers: [],
      newUserEmails: ["new@example.com"],
      assertInvitees: noCheck
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default org membership role."
    );
  });

  test("should refuse a custom role the org doesn't have", async () => {
    // Setup
    const { service, inRoot, root, licenseService } = await arrange();
    licenseService.setPlan(root.id, enterprisePlan());

    // Action
    const result = service.authorizeUserAdd({
      actor: inRoot(),
      role: "missing",
      newMembers: [],
      newUserEmails: ["new@example.com"],
      assertInvitees: noCheck
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toThrow(
      `Specified roles 'missing' was not found in the organization with ID '${root.id}'`
    );
  });

  test("should resolve a custom role to its id", async () => {
    // Setup
    const { service, inRoot, root, licenseService, seed } = await arrange();
    licenseService.setPlan(root.id, enterprisePlan());
    const auditor = await seed.role({ owner: { orgId: root.id }, slug: "auditor" });

    // Action
    const addition = await service.authorizeUserAdd({
      actor: inRoot(),
      role: "auditor",
      newMembers: [],
      newUserEmails: ["new@example.com"],
      assertInvitees: noCheck
    });

    // Assert
    expect(addition).toEqual({
      orgId: root.id,
      roles: [{ role: "auditor", isTemporary: false }],
      customRoleIds: new Map([["auditor", auditor.id]])
    });
  });

  test("should use the org's default role, by its slug, when none is given", async () => {
    // Setup
    const { service, inRoot, root, licenseService, seed, organizationStore } = await arrange();
    licenseService.setPlan(root.id, enterprisePlan());
    const auditor = await seed.role({ owner: { orgId: root.id }, slug: "auditor" });
    organizationStore.setDefaultMembershipRole(root.id, auditor.id);

    // Action
    const addition = await service.authorizeUserAdd({
      actor: inRoot(),
      newMembers: [],
      newUserEmails: ["new@example.com"],
      assertInvitees: noCheck
    });

    // Assert
    expect(addition.roles).toEqual([{ role: "auditor", isTemporary: false }]);
    expect(addition.customRoleIds).toEqual(new Map([["auditor", auditor.id]]));
  });

  test("should refuse a default custom role that no longer exists", async () => {
    // Setup
    const { service, inRoot, root, organizationStore } = await arrange();
    organizationStore.setDefaultMembershipRole(root.id, randomUUID());

    // Action
    const result = service.authorizeUserAdd({
      actor: inRoot(),
      newMembers: [],
      newUserEmails: ["new@example.com"],
      assertInvitees: noCheck
    });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Default custom role not found" }));
  });
});

describe("OrgUserMembershipService.addUserMember for invitations", () => {
  test("should add only the users who aren't members yet, with the authorized role", async () => {
    // Setup
    const { service, root, addUser, memberOf } = await arrange();
    const existing = await addUser(root.id, OrgMembershipRole.Admin);
    const added = randomUUID();

    // Action
    const result = await service.addUserMember({
      orgId: root.id,
      users: [{ userId: existing }, { userId: added, inviteEmail: "added@example.com" }],
      status: OrgMembershipStatus.Invited,
      addition: {
        orgId: root.id,
        roles: [{ role: OrgMembershipRole.NoAccess, isTemporary: false }],
        customRoleIds: new Map()
      }
    });

    // Assert
    expect(result).toEqual({ addedUserIds: [added] });
    expect((await memberOf(root.id, existing))?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Admin]);
    const membership = await memberOf(root.id, added);
    expect(membership?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.NoAccess]);
    expect(membership?.inviteEmail).toBe("added@example.com");
  });

  test("should count invitations against the free plan's seats under the org's invite seat lock", async () => {
    // Setup
    const { service, root, organizationLocks, licenseService, memberOf } = await arrange();
    licenseService.setPlan(root.id, { identityLimit: 3 });
    const plan = await licenseService.getPlan(root.id);
    const userId = randomUUID();

    // Action
    const result = await service.addUserMember({
      orgId: root.id,
      users: [{ userId }],
      status: OrgMembershipStatus.Invited,
      inviteSeatPlan: plan
    });

    // Assert
    expect(result).toEqual({ addedUserIds: [userId] });
    expect(organizationLocks.inviteSeatLocks).toEqual([root.id]);
    expect(await memberOf(root.id, userId)).not.toBeNull();
  });

  test("should add none of the invitees when they don't all fit, counting machine identities", async () => {
    // Setup
    const { service, root, licenseService, machineIdentitySeats, memberOf } = await arrange();
    licenseService.setPlan(root.id, { identityLimit: 3 });
    machineIdentitySeats.set(root.id, 1);
    const plan = await licenseService.getPlan(root.id);
    const userIds = [randomUUID(), randomUUID()];

    // Action
    const result = service.addUserMember({
      orgId: root.id,
      users: userIds.map((userId) => ({ userId })),
      status: OrgMembershipStatus.Invited,
      inviteSeatPlan: plan
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        name: "InviteUser",
        message:
          "Organizations on the free plan can have up to 3 members and machine identities, and pending invitations count toward that. This organization has 1 left, so invite at most 1 more people, revoke a pending invitation, or upgrade your plan to add more."
      })
    );
    expect(await memberOf(root.id, userIds[0])).toBeNull();
    expect(await memberOf(root.id, userIds[1])).toBeNull();
  });

  test("should not count users who are already members against the seats", async () => {
    // Setup
    const { service, root, licenseService, addUser } = await arrange();
    licenseService.setPlan(root.id, { identityLimit: 2 });
    const existing = await addUser(root.id, OrgMembershipRole.Member);
    const plan = await licenseService.getPlan(root.id);

    // Action
    const result = await service.addUserMember({
      orgId: root.id,
      users: [{ userId: existing }],
      status: OrgMembershipStatus.Invited,
      inviteSeatPlan: plan
    });

    // Assert
    expect(result).toEqual({ addedUserIds: [] });
  });
});

// An invitation always carries a role, so member:create alone never gets it through, except for No Access, which grants
// nothing and so cannot escalate anything.
describe("OrgUserMembershipService.authorizeUserAdd privilege boundary", () => {
  const arrangeActor = async ({
    actions,
    newPrivilegeSystem = true
  }: {
    actions: OrgPermissionMemberActions[];
    newPrivilegeSystem?: boolean;
  }) => {
    const fixture = await arrange();
    const org = actorOrg({ shouldUseNewPrivilegeSystem: newPrivilegeSystem });
    fixture.organizationStore.add(org);
    const role = await fixture.seed.role({
      owner: { orgId: org.id },
      slug: "inviter",
      permissions: packRules([{ action: actions, subject: OrgPermissionSubjects.Member }])
    });
    const actorId = randomUUID();
    await fixture.seed.membership({
      scope: AccessScope.Organization,
      orgId: org.id,
      actor: { userId: actorId },
      roles: [{ role: OrgMembershipRole.Custom, customRoleId: role.id }]
    });
    const add = (inviteRole: string) =>
      fixture.service.authorizeUserAdd({
        actor: actorContext({ principal: userPrincipal({ id: actorId }), org }),
        role: inviteRole,
        newMembers: [],
        newUserEmails: ["new@example.com"],
        assertInvitees: noCheck
      });
    return { add };
  };

  const createOnly = [OrgPermissionMemberActions.Read, OrgPermissionMemberActions.Create];

  test("should refuse an actor holding only member:create a real role on the new system", async () => {
    // Setup
    const creator = await arrangeActor({ actions: createOnly });
    const granter = await arrangeActor({ actions: [...createOnly, OrgPermissionMemberActions.GrantPrivileges] });

    // Action
    const refused = creator.add(OrgMembershipRole.Member);
    const allowed = granter.add(OrgMembershipRole.Member);

    // Assert
    await expect(refused).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(allowed).resolves.toMatchObject({
      roles: [expect.objectContaining({ role: OrgMembershipRole.Member })]
    });
  });

  test("should let an actor holding only member:create invite with No Access on either system", async () => {
    // Setup
    const newSystem = await arrangeActor({ actions: createOnly });
    const legacySystem = await arrangeActor({ actions: createOnly, newPrivilegeSystem: false });

    // Action
    const results = await Promise.all([
      newSystem.add(OrgMembershipRole.NoAccess),
      legacySystem.add(OrgMembershipRole.NoAccess)
    ]);

    // Assert
    results.forEach((addition) =>
      expect(addition.roles).toEqual([expect.objectContaining({ role: OrgMembershipRole.NoAccess })])
    );
  });

  test("should refuse an actor holding only member:create an admin role on the legacy system", async () => {
    // Setup
    const { add } = await arrangeActor({ actions: createOnly, newPrivilegeSystem: false });

    // Action
    const result = add(OrgMembershipRole.Admin);

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});
