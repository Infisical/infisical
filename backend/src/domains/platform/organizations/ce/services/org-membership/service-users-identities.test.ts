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
import { TOrgMemberChange } from "./service";

const member = (role: string) => ({ role, isTemporary: false });

// Root org plus a sub-org. The acting user is root admin unless a test says otherwise.
const arrange = async ({
  actorRole = OrgMembershipRole.Admin,
  newPrivilegeSystem = true
}: { actorRole?: string; newPrivilegeSystem?: boolean } = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const { organizationStore, orgMembershipService } = buildOrganizations({ ...accessControl, licenseService });
  const root = actorOrg({ shouldUseNewPrivilegeSystem: newPrivilegeSystem });
  const subOrg = actorOrg({ rootOrgId: root.id, parentOrgId: root.id });
  organizationStore.add(root);
  organizationStore.add(subOrg);
  const { seed } = accessControl;
  const actorId = randomUUID();
  const addUser = async (orgId: string, role: string, userId = randomUUID(), customRoleId?: string) => {
    const membership = await seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      roles: [{ role, customRoleId }]
    });
    return { userId, membershipId: membership.id };
  };
  await addUser(root.id, actorRole, actorId);
  const principal = userPrincipal({ id: actorId });
  const inRoot = () => actorContext({ principal, org: root });
  const inSubOrg = () => actorContext({ principal, org: subOrg });
  const memberOf = (orgId: string, actor: Actor) =>
    accessControl.membershipService.getMember({ scope: AccessScope.Organization, orgId }, actor);
  const apply = (change: TOrgMemberChange) =>
    accessControl.transactionRunner.run(({ tx }) => orgMembershipService!.within(tx).applyChange(change));
  return {
    ...accessControl,
    service: orgMembershipService!,
    organizationStore,
    licenseService,
    root,
    subOrg,
    actorId,
    addUser,
    inRoot,
    inSubOrg,
    memberOf,
    apply
  };
};

describe("OrgMembershipService.authorizeUserUpdate", () => {
  test("should answer another org's membership as not found", async () => {
    // Setup
    const { service, inRoot, root, addUser } = await arrange();
    const elsewhere = await addUser(randomUUID(), OrgMembershipRole.Member);

    // Action
    const result = service.authorizeUserUpdate({
      actor: inRoot(),
      orgId: root.id,
      membershipId: elsewhere.membershipId,
      role: OrgMembershipRole.Admin
    });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Organization membership with ID '${elsewhere.membershipId}' not found` })
    );
  });

  test("should run the caller's target check before any boundary check", async () => {
    // Setup
    const { service, inRoot, root, addUser } = await arrange();
    const target = await addUser(root.id, OrgMembershipRole.Member);
    const refusal = new Error("Cannot update own organization membership");

    // Action
    const result = service.authorizeUserUpdate({
      actor: inRoot(),
      orgId: root.id,
      membershipId: target.membershipId,
      role: OrgMembershipRole.Admin,
      assertTarget: () => {
        throw refusal;
      }
    });

    // Assert
    await expect(result).rejects.toBe(refusal);
  });

  test("should refuse a custom role the org doesn't have", async () => {
    // Setup
    const { service, inRoot, root, addUser } = await arrange();
    const target = await addUser(root.id, OrgMembershipRole.Member);

    // Action
    const result = service.authorizeUserUpdate({
      actor: inRoot(),
      orgId: root.id,
      membershipId: target.membershipId,
      role: "missing-role"
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ name: "UpdateMembership", message: "Organization role not found" })
    );
  });

  test("should refuse a custom role off the RBAC plan", async () => {
    // Setup
    const { service, inRoot, root, addUser, seed } = await arrange();
    const target = await addUser(root.id, OrgMembershipRole.Member);
    await seed.role({ owner: { orgId: root.id }, slug: "auditor" });

    // Action
    const result = service.authorizeUserUpdate({
      actor: inRoot(),
      orgId: root.id,
      membershipId: target.membershipId,
      role: "auditor"
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to assign custom role due to RBAC restriction. Upgrade plan to assign custom role to member."
    );
  });

  test("should refuse a member manager changing an admin's role on the legacy privilege system", async () => {
    // Setup
    const { service, root, addUser, seed } = await arrange({ newPrivilegeSystem: false });
    const manager = await seed.role({
      owner: { orgId: root.id },
      slug: "member-manager",
      permissions: packRules([
        {
          action: [
            OrgPermissionMemberActions.Read,
            OrgPermissionMemberActions.Edit,
            OrgPermissionMemberActions.GrantPrivileges
          ],
          subject: OrgPermissionSubjects.Member
        }
      ])
    });
    const managerUser = await addUser(root.id, OrgMembershipRole.Custom, randomUUID(), manager.id);
    const admin = await addUser(root.id, OrgMembershipRole.Admin);

    // Action
    const result = service.authorizeUserUpdate({
      actor: actorContext({ principal: userPrincipal({ id: managerUser.userId }), org: root }),
      orgId: root.id,
      membershipId: admin.membershipId,
      role: OrgMembershipRole.NoAccess
    });

    // Assert
    await expect(result).rejects.toThrow("Failed to change the roles or attributes of this org member");
  });

  test("should refuse granting a role above the acting member manager on the legacy privilege system", async () => {
    // Setup
    const { service, root, addUser, seed } = await arrange({ newPrivilegeSystem: false });
    const manager = await seed.role({
      owner: { orgId: root.id },
      slug: "member-manager",
      permissions: packRules([
        {
          action: [
            OrgPermissionMemberActions.Read,
            OrgPermissionMemberActions.Edit,
            OrgPermissionMemberActions.GrantPrivileges
          ],
          subject: OrgPermissionSubjects.Member
        }
      ])
    });
    const managerUser = await addUser(root.id, OrgMembershipRole.Custom, randomUUID(), manager.id);
    const target = await addUser(root.id, OrgMembershipRole.NoAccess);

    // Action
    const result = service.authorizeUserUpdate({
      actor: actorContext({ principal: userPrincipal({ id: managerUser.userId }), org: root }),
      orgId: root.id,
      membershipId: target.membershipId,
      role: OrgMembershipRole.Admin
    });

    // Assert
    await expect(result).rejects.toThrow("Failed to assign the requested role to an org member");
  });

  test("should refuse demoting the org's last admin and leave the membership as it was", async () => {
    // Setup
    const { service, inRoot, root, actorId, memberOf, apply } = await arrange();
    const actorMembership = await memberOf(root.id, Actor.user(actorId));
    const change = await service.authorizeUserUpdate({
      actor: inRoot(),
      orgId: root.id,
      membershipId: actorMembership!.id,
      role: OrgMembershipRole.Member
    });

    // Action
    const result = apply(change);

    // Assert
    await expect(result).rejects.toThrow(
      "This action would leave the organization with no admin. Promote another user to admin first."
    );
    const after = await memberOf(root.id, Actor.user(actorId));
    expect(after?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Admin]);
  });

  test("should apply a role, activation and attributes change in one write", async () => {
    // Setup
    const { service, inRoot, root, addUser, memberOf, apply, grantStore } = await arrange();
    const target = await addUser(root.id, OrgMembershipRole.Member);
    const change = await service.authorizeUserUpdate({
      actor: inRoot(),
      orgId: root.id,
      membershipId: target.membershipId,
      role: OrgMembershipRole.NoAccess,
      isActive: false,
      metadata: [{ key: "team", value: "platform" }]
    });

    // Action
    const { wasActive } = await apply(change);

    // Assert
    const after = await memberOf(root.id, Actor.user(target.userId));
    expect([wasActive, after?.isActive, after?.roles.map((role) => role.role)]).toEqual([
      true,
      false,
      [OrgMembershipRole.NoAccess]
    ]);
    expect([...grantStore.rows.attributes.values()].map(({ key, value }) => [key, value])).toEqual([
      ["team", "platform"]
    ]);
  });
});

describe("OrgMembershipService.authorizeUserRemoval", () => {
  test("should name every membership it can't find", async () => {
    // Setup
    const { service, inRoot, root, addUser } = await arrange();
    const found = await addUser(root.id, OrgMembershipRole.Member);
    const [first, second] = [randomUUID(), randomUUID()];

    // Action
    const result = service.authorizeUserRemoval({
      actor: inRoot(),
      orgId: root.id,
      membershipIds: [found.membershipId, first, second]
    });

    // Assert
    await expect(result).rejects.toThrow(`Organization membership with ID '${first}', '${second}' not found`);
  });

  // Old privilege system: a removal is bounded by what the target holds. New one: only by the remove permission.
  test("should refuse removing a member who holds more than the actor on the old privilege system", async () => {
    // Setup
    const { service, root, addUser, seed, licenseService } = await arrange({
      actorRole: OrgMembershipRole.Member,
      newPrivilegeSystem: false
    });
    licenseService.setPlan(root.id, enterprisePlan());
    const remover = await seed.role({
      owner: { orgId: root.id },
      slug: "member-remover",
      permissions: packRules([
        {
          action: [OrgPermissionMemberActions.Delete, OrgPermissionMemberActions.Read],
          subject: OrgPermissionSubjects.Member
        }
      ])
    });
    const removerUser = await addUser(root.id, OrgMembershipRole.Custom, randomUUID(), remover.id);
    const admin = await addUser(root.id, OrgMembershipRole.Admin);

    // Action
    const result = service.authorizeUserRemoval({
      actor: actorContext({ principal: userPrincipal({ id: removerUser.userId }), org: root }),
      orgId: root.id,
      membershipIds: [admin.membershipId]
    });

    // Assert
    await expect(result).rejects.toThrow("Failed to remove this member from the organization");
  });
});

describe("OrgMembershipService identities", () => {
  test("should refuse a caller without the identity permission before checking the identity", async () => {
    // Setup
    const { service, root, addUser } = await arrange({ actorRole: OrgMembershipRole.Member });
    const caller = await addUser(root.id, OrgMembershipRole.NoAccess);
    const assertIdentity = vi.fn();

    // Action
    const result = service.authorizeIdentityAdd({
      actor: actorContext({ principal: userPrincipal({ id: caller.userId }), org: root }),
      identityId: randomUUID(),
      roles: [member(OrgMembershipRole.Member)],
      assertIdentity
    });

    // Assert
    await expect(result).rejects.toThrow();
    expect(assertIdentity).not.toHaveBeenCalled();
  });

  test("should add an identity once and refuse it as a member the second time", async () => {
    // Setup
    const { service, inSubOrg, subOrg, addUser, actorId, memberOf, transactionRunner } = await arrange();
    await addUser(subOrg.id, OrgMembershipRole.Admin, actorId);
    const identityId = randomUUID();
    const addition = await service.authorizeIdentityAdd({
      actor: inSubOrg(),
      identityId,
      roles: [member(OrgMembershipRole.Member)],
      assertIdentity: () => undefined
    });
    await transactionRunner.run(({ tx }) => service.within(tx).addMember(addition));

    // Action
    const again = transactionRunner.run(({ tx }) => service.within(tx).addMember(addition));

    // Assert
    await expect(again).rejects.toThrow("Identity is already a member");
    expect(await memberOf(subOrg.id, Actor.identity(identityId))).not.toBeNull();
  });

  test("should refuse only temporary roles before saying the identity isn't a member", async () => {
    // Setup
    const { service, inRoot } = await arrange();

    // Action
    const result = service.authorizeIdentityUpdate({
      actor: inRoot(),
      identityId: randomUUID(),
      roles: [
        { role: OrgMembershipRole.Member, isTemporary: true, temporaryRange: "1h", temporaryAccessStartTime: "now" }
      ],
      assertIdentity: () => undefined
    });

    // Assert
    await expect(result).rejects.toThrow("Identity must have at least one permanent role");
  });

  test("should refuse removing an identity that isn't a member", async () => {
    // Setup
    const { service, inSubOrg, subOrg, addUser, actorId } = await arrange();
    await addUser(subOrg.id, OrgMembershipRole.Admin, actorId);

    // Action
    const result = service.authorizeIdentityRemoval({
      actor: inSubOrg(),
      identityId: randomUUID(),
      assertIdentity: () => undefined
    });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Identity doesn't have membership" }));
  });
});

describe("OrgMembershipService.within(tx).removeUsers", () => {
  test("should take the user out of the org, its sub-orgs and the groups they own", async () => {
    // Setup
    const { service, root, subOrg, addUser, memberOf, seed, transactionRunner, grantStore } = await arrange();
    const target = await addUser(root.id, OrgMembershipRole.Member);
    await addUser(subOrg.id, OrgMembershipRole.Member, target.userId);
    const group = await seed.group({ orgId: root.id });
    await seed.groupMember({ groupId: group.id, userId: target.userId });

    // Action
    const result = await transactionRunner.run(({ tx }) =>
      service.within(tx).removeUsers({ orgId: root.id, membershipIds: [target.membershipId], subOrgIds: [subOrg.id] })
    );

    // Assert
    expect(result.userIds).toEqual([target.userId]);
    expect(result.removed.map((membership) => membership.id)).toEqual([target.membershipId]);
    expect(await memberOf(root.id, Actor.user(target.userId))).toBeNull();
    expect(await memberOf(subOrg.id, Actor.user(target.userId))).toBeNull();
    expect([...grantStore.rows.userGroupMembers.values()].filter((row) => row.userId === target.userId)).toEqual([]);
  });

  test("should refuse removing the caller and leave the membership in place", async () => {
    // Setup
    const { service, root, addUser, memberOf, transactionRunner } = await arrange();
    const self = await addUser(root.id, OrgMembershipRole.Member);

    // Action
    const result = transactionRunner.run(({ tx }) =>
      service.within(tx).removeUsers({
        orgId: root.id,
        membershipIds: [self.membershipId],
        subOrgIds: [],
        removedByUserId: self.userId
      })
    );

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "You cannot remove yourself from an organization" })
    );
    expect(await memberOf(root.id, Actor.user(self.userId))).not.toBeNull();
  });

  test("should refuse removing the org's last admin before saying the caller can't remove themselves", async () => {
    // Setup
    const { service, root, actorId, memberOf, transactionRunner } = await arrange();
    const admin = await memberOf(root.id, Actor.user(actorId));

    // Action
    const result = transactionRunner.run(({ tx }) =>
      service.within(tx).removeUsers({
        orgId: root.id,
        membershipIds: [admin!.id],
        subOrgIds: [],
        removedByUserId: actorId
      })
    );

    // Assert
    await expect(result).rejects.not.toThrow("You cannot remove yourself from an organization");
    expect(await memberOf(root.id, Actor.user(actorId))).not.toBeNull();
  });
});

describe("OrgMembershipService.addUserMember", () => {
  test("should add the user with the org's default role, its invite email and the given status", async () => {
    // Setup
    const { service, root, memberOf } = await arrange();
    const userId = randomUUID();

    // Action
    const result = await service.addUserMember({
      orgId: root.id,
      users: [{ userId, inviteEmail: "new@example.com" }],
      status: OrgMembershipStatus.Invited
    });

    // Assert
    const membership = await memberOf(root.id, Actor.user(userId));
    expect(result).toEqual({ addedUserIds: [userId] });
    expect(membership?.status).toBe(OrgMembershipStatus.Invited);
    expect(membership?.inviteEmail).toBe("new@example.com");
    expect(membership?.isActive).toBe(true);
    expect(membership?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Member]);
  });

  test("should add the membership deactivated when asked, leaving an existing one as it is", async () => {
    // Setup
    const { service, root, memberOf } = await arrange();
    const existing = randomUUID();
    await service.addUserMember({ orgId: root.id, users: [{ userId: existing }], status: OrgMembershipStatus.Invited });
    const added = randomUUID();

    // Action
    await service.addUserMember({
      orgId: root.id,
      users: [{ userId: existing }, { userId: added }],
      status: OrgMembershipStatus.Invited,
      isActive: false
    });

    // Assert
    expect((await memberOf(root.id, Actor.user(added)))?.isActive).toBe(false);
    expect((await memberOf(root.id, Actor.user(existing)))?.isActive).toBe(true);
  });

  test("should assign a custom default role by its id", async () => {
    // Setup
    const { service, root, memberOf, organizationStore, seed } = await arrange();
    const customRole = await seed.role({ owner: { orgId: root.id }, slug: "auditor" });
    organizationStore.setDefaultMembershipRole(root.id, customRole.id);
    const userId = randomUUID();

    // Action
    await service.addUserMember({ orgId: root.id, users: [{ userId }], status: OrgMembershipStatus.Invited });

    // Assert
    const membership = await memberOf(root.id, Actor.user(userId));
    expect(membership?.roles.map((role) => [role.role, role.customRoleId])).toEqual([
      [OrgMembershipRole.Custom, customRole.id]
    ]);
  });

  test("should leave an existing membership as it is and still replace the user's attributes", async () => {
    // Setup
    const { service, root, memberOf, addUser, grantStore } = await arrange();
    const { userId } = await addUser(root.id, OrgMembershipRole.Admin);

    // Action
    const result = await service.addUserMember({
      orgId: root.id,
      users: [{ userId }],
      status: OrgMembershipStatus.Invited,
      seatCheckVia: "saml",
      attributes: [{ key: "team", value: "infra" }]
    });

    // Assert
    const membership = await memberOf(root.id, Actor.user(userId));
    const attributes = [...grantStore.rows.attributes.values()].filter((row) => row.userId === userId);
    expect(result).toEqual({ addedUserIds: [] });
    expect(membership?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Admin]);
    expect(attributes.map(({ key, value }) => ({ key, value }))).toEqual([{ key: "team", value: "infra" }]);
  });

  test("should refuse an inactive membership only when asked to", async () => {
    // Setup
    const { service, root, seed } = await arrange();
    const userId = randomUUID();
    await seed.membership({ scope: AccessScope.Organization, orgId: root.id, actor: { userId }, isActive: false });

    // Action
    const refused = service.addUserMember({
      orgId: root.id,
      users: [{ userId }],
      status: OrgMembershipStatus.Invited,
      refuseInactive: true
    });
    const kept = await service.addUserMember({
      orgId: root.id,
      users: [{ userId }],
      status: OrgMembershipStatus.Invited
    });

    // Assert
    await expect(refused).rejects.toThrow(PermissionDeniedError);
    await expect(refused).rejects.toThrow("User organization membership is inactive");
    expect(kept).toEqual({ addedUserIds: [] });
  });

  test("should refuse a new member once the plan's seats are used, naming the provisioning method", async () => {
    // Setup
    const { service, root, memberOf, licenseService } = await arrange();
    licenseService.setPlan(root.id, { identityLimit: 1 });
    licenseService.getSeatUsage = async () => SeatUsage.create({ membersUsed: 1, identitiesUsed: 1 });
    const userId = randomUUID();

    // Action
    const result = service.addUserMember({
      orgId: root.id,
      users: [{ userId }],
      status: OrgMembershipStatus.Invited,
      seatCheckVia: "oidc"
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to create new member via OIDC due to member limit reached. Upgrade plan to add more members."
    );
    expect(await memberOf(root.id, Actor.user(userId))).toBeNull();
  });

  test("should answer a missing org as not found", async () => {
    // Setup
    const { service } = await arrange();

    // Action
    const result = service.addUserMember({
      orgId: randomUUID(),
      users: [{ userId: randomUUID() }],
      status: OrgMembershipStatus.Invited
    });

    // Assert
    await expect(result).rejects.toThrow(EntityNotFoundError);
  });
});
