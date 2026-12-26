import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus, ProjectMembershipRole } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";

import { Membership, TMembershipScope } from "../../models/membership";
import { buildAccessControl } from "../../testing/build-access-control";
import { ORG_MEMBERSHIP_REMOVED_EVENT, ScopedMembershipRemovedEvent } from "../helpers/membership-events";

const ORG_ROLES = Object.values(OrgMembershipRole);
const PROJECT_ROLES = Object.values(ProjectMembershipRole);
const ALL_PLAN = { customRoles: true, temporaryAccess: true };
const NO_RBAC = { customRoles: false, temporaryAccess: true };
const ORG_ADMIN_REFUSAL =
  "This action would leave the organization with no admin. Promote another user to admin first.";

const arrange = () => {
  const built = buildAccessControl();
  const orgId = randomUUID();
  const projectId = randomUUID();
  const orgScope: TMembershipScope = { scope: AccessScope.Organization, orgId };
  const projectScope: TMembershipScope = { scope: AccessScope.Project, orgId, projectId };
  const orgAdmin = (userId = randomUUID()) =>
    built.seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId }, roles: [{ role: "admin" }] });
  const retainOrgAdmin = {
    role: OrgMembershipRole.Admin,
    scope: { scope: "org" as const, orgId },
    holders: { usersOnly: true, countsUnexpiredTemporary: false },
    enforced: "always" as const,
    refusal: ORG_ADMIN_REFUSAL
  };
  const retainProjectAdmin = {
    role: ProjectMembershipRole.Admin,
    scope: { scope: "project" as const, projectId },
    holders: { usersOnly: false, countsUnexpiredTemporary: true },
    enforced: "when-losing-a-holder" as const,
    refusal: "PAM must keep at least one admin"
  };
  return { ...built, orgId, projectId, orgScope, projectScope, orgAdmin, retainOrgAdmin, retainProjectAdmin };
};

describe("MembershipService.addMembers", () => {
  test("should add the actor with its roles", async () => {
    // Setup
    const { membershipService, projectScope } = arrange();
    const actor = Actor.identity(randomUUID());

    // Action
    await membershipService.addMembers({
      scope: projectScope,
      actors: [actor],
      roles: [{ role: "viewer", isTemporary: false }],
      builtInRoles: PROJECT_ROLES,
      plan: ALL_PLAN
    });

    // Assert
    const member = await membershipService.getMember(projectScope, actor);
    expect(member?.roles.map((role) => role.role)).toEqual(["viewer"]);
  });

  test("should skip an actor that is already a member", async () => {
    // Setup
    const { membershipService, projectScope } = arrange();
    const actor = Actor.user(randomUUID());
    const input = {
      scope: projectScope,
      actors: [actor],
      roles: [{ role: "viewer", isTemporary: false }],
      builtInRoles: PROJECT_ROLES,
      plan: ALL_PLAN
    };
    await membershipService.addMembers(input);

    // Action
    const result = await membershipService.addMembers({ ...input, roles: [{ role: "admin", isTemporary: false }] });

    // Assert
    expect(result.added).toEqual([]);
    expect((await membershipService.getMember(projectScope, actor))?.roles.map((role) => role.role)).toEqual([
      "viewer"
    ]);
  });

  test("should refuse an actor that is already a member when asked to", async () => {
    // Setup
    const { membershipService, projectScope } = arrange();
    const group = Actor.group(randomUUID());
    const input = {
      scope: projectScope,
      actors: [group],
      roles: [{ role: "viewer", isTemporary: false }],
      builtInRoles: PROJECT_ROLES,
      plan: ALL_PLAN,
      ifAlreadyMember: "refuse" as const
    };
    await membershipService.addMembers(input);

    // Action
    const result = membershipService.addMembers(input);

    // Assert
    await expect(result).rejects.toThrow("Group is already a member");
  });

  test.each([
    [Actor.user(randomUUID()), "Failed to set custom default role due to plan RBAC restriction"],
    [Actor.identity(randomUUID()), "Failed to assign custom role to identity due to plan RBAC restriction"],
    [Actor.group(randomUUID()), "Failed to assign custom role to group due to plan RBAC restriction"]
  ])("should refuse a custom role off the RBAC plan for %s and add nothing", async (actor, message) => {
    // Setup
    const { membershipService, projectScope, projectId, seed } = arrange();
    await seed.role({ owner: { projectId }, slug: "auditor" });

    // Action
    const result = membershipService.addMembers({
      scope: projectScope,
      actors: [actor],
      roles: [{ role: "auditor", isTemporary: false }],
      builtInRoles: PROJECT_ROLES,
      plan: NO_RBAC
    });

    // Assert
    await expect(result).rejects.toThrow(message);
    expect(await membershipService.listMembers(projectScope)).toEqual([]);
  });

  test("should refuse a custom role the scope doesn't have", async () => {
    // Setup
    const { membershipService, projectScope } = arrange();

    // Action
    const result = membershipService.addMembers({
      scope: projectScope,
      actors: [Actor.user(randomUUID())],
      roles: [{ role: "auditor", isTemporary: false }],
      builtInRoles: PROJECT_ROLES,
      plan: ALL_PLAN
    });

    // Assert
    await expect(result).rejects.toThrow("One or more custom roles not found");
  });

  test("should refuse a temporary role when the plan has no temporary access", async () => {
    // Setup
    const { membershipService, projectScope } = arrange();

    // Action
    const result = membershipService.addMembers({
      scope: projectScope,
      actors: [Actor.user(randomUUID())],
      roles: [
        { role: "viewer", isTemporary: false },
        { role: "admin", isTemporary: true, temporaryRange: "1h", temporaryAccessStartTime: new Date() }
      ],
      builtInRoles: PROJECT_ROLES,
      plan: { customRoles: true, temporaryAccess: false }
    });

    // Assert
    await expect(result).rejects.toThrow("Temporary access is not available on your current plan");
  });

  test("should refuse a user with no active org access under the org-access locks, adding nothing", async () => {
    // Setup
    const { membershipService, projectScope, orgId, takenLocks } = arrange();
    const userId = randomUUID();

    // Action
    const result = membershipService.addMembers({
      scope: projectScope,
      actors: [Actor.user(userId)],
      roles: [{ role: "viewer", isTemporary: false }],
      builtInRoles: PROJECT_ROLES,
      plan: ALL_PLAN,
      parentAccess: { rootOrgId: orgId }
    });

    // Assert
    await expect(result).rejects.toThrow(
      `'${userId}' is no longer an active member of this organization, so access was not granted.`
    );
    expect(takenLocks()).toEqual([`org-access-reconcile:${userId}`]);
    expect(await membershipService.listMembers(projectScope)).toEqual([]);
  });

  test("should add a user who reaches the org through a group", async () => {
    // Setup
    const { membershipService, projectScope, orgId, seed } = arrange();
    const userId = randomUUID();
    const group = await seed.group({ orgId });
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
    await seed.groupMember({ groupId: group.id, userId });

    // Action
    const result = await membershipService.addMembers({
      scope: projectScope,
      actors: [Actor.user(userId)],
      roles: [{ role: "viewer", isTemporary: false }],
      builtInRoles: PROJECT_ROLES,
      plan: ALL_PLAN,
      parentAccess: { rootOrgId: orgId }
    });

    // Assert
    expect(result.added).toHaveLength(1);
  });
});

describe("MembershipService.removeMembers", () => {
  test("should refuse to remove the org's last admin and keep the membership", async () => {
    // Setup
    const { membershipService, orgScope, orgAdmin, retainOrgAdmin } = arrange();
    const userId = randomUUID();
    await orgAdmin(userId);

    // Action
    const result = membershipService.removeMembers({
      scope: orgScope,
      actors: [Actor.user(userId)],
      mustRetainRole: retainOrgAdmin
    });

    // Assert
    await expect(result).rejects.toThrow(ORG_ADMIN_REFUSAL);
    expect(await membershipService.getMember(orgScope, Actor.user(userId))).not.toBeNull();
  });

  test("should remove an org admin while another stays, and emit the org removal in the transaction", async () => {
    // Setup
    const { membershipService, orgScope, orgId, orgAdmin, retainOrgAdmin, eventEmitterService } = arrange();
    const userId = randomUUID();
    await orgAdmin(userId);
    await orgAdmin();

    // Action
    await membershipService.removeMembers({
      scope: orgScope,
      actors: [Actor.user(userId)],
      mustRetainRole: retainOrgAdmin
    });

    // Assert
    expect(await membershipService.getMember(orgScope, Actor.user(userId))).toBeNull();
    expect(eventEmitterService.emittedInTransaction.flatMap((entry) => entry.events)).toEqual([
      expect.objectContaining({
        type: ORG_MEMBERSHIP_REMOVED_EVENT,
        data: { orgId, actorType: "user", actorId: userId }
      })
    ]);
  });

  test("should delete the actor's privileges in the project and emit the scoped removal", async () => {
    // Setup
    const { membershipService, projectScope, orgId, projectId, seed, grantStore, eventEmitterService } = arrange();
    const userId = randomUUID();
    await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId } });
    await seed.privilege({ actor: { userId }, projectId });

    // Action
    await membershipService.removeMembers({ scope: projectScope, actors: [Actor.user(userId)] });

    // Assert
    expect(grantStore.rows.privileges.size).toBe(0);
    expect(eventEmitterService.emitted.map((event) => event.type)).toEqual([ScopedMembershipRemovedEvent.type]);
  });

  test("should report the approval grants behind the privileges it deletes, in the removal's transaction", async () => {
    // Setup
    const { membershipService, projectScope, orgId, projectId, seed, closedPrivilegeGrants } = arrange();
    const userId = randomUUID();
    const grantId = randomUUID();
    await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId } });
    const granted = await seed.privilege({ actor: { userId }, projectId });
    granted.grantId = grantId;
    await seed.privilege({ actor: { userId }, projectId });

    // Action
    await membershipService.removeMembers({ scope: projectScope, actors: [Actor.user(userId)] });

    // Assert
    expect(closedPrivilegeGrants).toEqual([[grantId]]);
  });

  test("should let a change that touches no live admin through in a project with none", async () => {
    // Setup
    const { membershipService, projectScope, orgId, projectId, seed, retainProjectAdmin } = arrange();
    const userId = randomUUID();
    await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId } });

    // Action
    await membershipService.removeMembers({
      scope: projectScope,
      actors: [Actor.user(userId)],
      mustRetainRole: retainProjectAdmin
    });

    // Assert
    expect(await membershipService.getMember(projectScope, Actor.user(userId))).toBeNull();
  });

  test("should refuse to remove a project's last live admin with the owner's refusal", async () => {
    // Setup
    const { membershipService, projectScope, orgId, projectId, seed, retainProjectAdmin } = arrange();
    const identityId = randomUUID();
    await seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor: { identityId },
      roles: [{ role: "admin" }]
    });

    // Action
    const result = membershipService.removeMembers({
      scope: projectScope,
      actors: [Actor.identity(identityId)],
      mustRetainRole: retainProjectAdmin
    });

    // Assert
    await expect(result).rejects.toThrow("PAM must keep at least one admin");
  });
});

describe("MembershipService.changeMembership", () => {
  test("should refuse to demote the org's last admin and keep the role", async () => {
    // Setup
    const { membershipService, orgScope, orgAdmin, retainOrgAdmin } = arrange();
    const userId = randomUUID();
    const { id } = await orgAdmin(userId);

    // Action
    const result = membershipService.changeMembership({
      membershipId: id,
      roles: [{ role: OrgMembershipRole.Member, isTemporary: false }],
      builtInRoles: ORG_ROLES,
      plan: ALL_PLAN,
      mustRetainRole: retainOrgAdmin
    });

    // Assert
    await expect(result).rejects.toThrow(ORG_ADMIN_REFUSAL);
    expect((await membershipService.getMember(orgScope, Actor.user(userId)))?.roles.map((role) => role.role)).toEqual([
      "admin"
    ]);
  });

  test("should deactivate a membership", async () => {
    // Setup
    const { membershipService, orgScope, orgAdmin, retainOrgAdmin } = arrange();
    await orgAdmin();
    const userId = randomUUID();
    const { id } = await orgAdmin(userId);

    // Action
    await membershipService.changeMembership({ membershipId: id, isActive: false, mustRetainRole: retainOrgAdmin });

    // Assert
    expect((await membershipService.getMember(orgScope, Actor.user(userId)))?.isActive).toBe(false);
  });

  test("should refuse a membership that doesn't exist", async () => {
    // Setup
    const { membershipService } = arrange();
    const membershipId = randomUUID();

    // Action
    const result = membershipService.changeMembership({ membershipId, isActive: false });

    // Assert
    await expect(result).rejects.toThrow(`Membership with ID '${membershipId}' not found`);
  });
});

describe("MembershipService last-admin rule with holders the owner judged before the write", () => {
  const OWNER_REFUSAL = "At least one Admin must remain on this certificate authority.";

  // A judged [a] while b was not yet an admin. Then b is promoted and a removed, both committed, before the pending
  // change to b takes the last-admin lock.
  const arrangeHandoff = async () => {
    const built = arrange();
    const { membershipService, projectScope, orgId, projectId, seed } = built;
    const a = await seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor: { userId: randomUUID() },
      roles: [{ role: "admin" }]
    });
    const b = await seed.membership({
      scope: AccessScope.Project,
      orgId,
      projectId,
      actor: { userId: randomUUID() },
      roles: [{ role: "member" }]
    });
    const judgedBeforeTheWrite = {
      role: ProjectMembershipRole.Admin,
      scope: { scope: "project" as const, projectId },
      holders: { usersOnly: false, countsUnexpiredTemporary: false },
      judgedHolders: { canAct: [a.id], cannotAct: [] },
      enforced: "when-losing-a-holder" as const,
      refusal: OWNER_REFUSAL
    };
    await membershipService.changeMembership({
      membershipId: b.id,
      roles: [{ role: ProjectMembershipRole.Admin, isTemporary: false }],
      builtInRoles: PROJECT_ROLES,
      plan: ALL_PLAN
    });
    await membershipService.removeMembers({ scope: projectScope, membershipIds: [a.id] });
    const rolesOfB = async () => (await membershipService.getMemberById(b.id))?.roles.map((role) => role.role);
    return { membershipService, projectScope, b, judgedBeforeTheWrite, rolesOfB };
  };

  test("should refuse removing an admin promoted after the judgement when it is now the only one", async () => {
    // Setup
    const { membershipService, projectScope, b, judgedBeforeTheWrite, rolesOfB } = await arrangeHandoff();

    // Action
    const result = membershipService.removeMembers({
      scope: projectScope,
      membershipIds: [b.id],
      mustRetainRole: judgedBeforeTheWrite
    });

    // Assert
    await expect(result).rejects.toThrow(OWNER_REFUSAL);
    expect(await rolesOfB()).toEqual(["admin"]);
  });

  test("should refuse demoting an admin promoted after the judgement when it is now the only one", async () => {
    // Setup
    const { membershipService, b, judgedBeforeTheWrite, rolesOfB } = await arrangeHandoff();

    // Action
    const result = membershipService.changeMembership({
      membershipId: b.id,
      roles: [{ role: "member", isTemporary: false }],
      builtInRoles: PROJECT_ROLES,
      plan: ALL_PLAN,
      mustRetainRole: judgedBeforeTheWrite
    });

    // Assert
    await expect(result).rejects.toThrow(OWNER_REFUSAL);
    expect(await rolesOfB()).toEqual(["admin"]);
  });
});

describe("MembershipService.within", () => {
  test("should drop what it wrote when the caller's transaction fails", async () => {
    // Setup
    const { membershipService, transactionRunner, projectScope } = arrange();
    const actor = Actor.user(randomUUID());

    // Action
    const result = transactionRunner.run(async ({ tx }) => {
      await membershipService.within(tx).addMembers({
        scope: projectScope,
        actors: [actor],
        roles: [{ role: "viewer", isTemporary: false }],
        customRoleIds: new Map()
      });
      throw new Error("caller failed");
    });

    // Assert
    await expect(result).rejects.toThrow("caller failed");
    expect(await membershipService.getMember(projectScope, actor)).toBeNull();
  });

  test("should report the approval grants behind the privileges a project access revocation deletes", async () => {
    // Setup
    const { membershipService, transactionRunner, privilegeStore, seed, orgId, projectId, closedPrivilegeGrants } =
      arrange();
    privilegeStore.useProjects(() => [{ id: projectId, orgId }]);
    const userId = randomUUID();
    const grantId = randomUUID();
    await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId } });
    const granted = await seed.privilege({ actor: { userId }, projectId });
    granted.grantId = grantId;

    // Action
    await transactionRunner.run(({ tx }) =>
      membershipService.within(tx).revokeProjectAccessInOrgs({ orgIds: [orgId], userIds: [userId], identityIds: [] })
    );

    // Assert
    expect(closedPrivilegeGrants).toEqual([[grantId]]);
  });

  test("should report the approval grants behind the unreachable privileges it reaps", async () => {
    // Setup
    const { membershipService, transactionRunner, privilegeStore, seed, orgId, projectId, closedPrivilegeGrants } =
      arrange();
    privilegeStore.useProjects(() => [{ id: projectId, orgId }]);
    const userId = randomUUID();
    const grantId = randomUUID();
    const granted = await seed.privilege({ actor: { userId }, projectId });
    granted.grantId = grantId;

    // Action
    const reaped = await transactionRunner.run(({ tx }) =>
      membershipService
        .within(tx)
        .reapUnreachablePrivilegesInOrgs({ orgIds: [orgId], userIds: [userId], identityIds: [] })
    );

    // Assert
    expect(reaped).toBe(1);
    expect(closedPrivilegeGrants).toEqual([[grantId]]);
  });

  test("should read actors' memberships as its transaction left them", async () => {
    // Setup
    const { membershipService, transactionRunner, seed, orgId, projectId } = arrange();
    const [removed, kept] = [randomUUID(), randomUUID()];
    const scope = { scope: AccessScope.Project, orgId, projectId } as const;
    await seed.membership({ ...scope, actor: { userId: removed } });
    await seed.membership({ ...scope, actor: { userId: kept } });

    // Action
    const members = await transactionRunner.run(async ({ tx }) => {
      await membershipService.within(tx).removeMembers({ scope, actors: [Actor.user(removed)] });
      return membershipService.within(tx).findMembersByActors(scope, [Actor.user(removed), Actor.user(kept)]);
    });

    // Assert
    expect(members.map((member) => member.actor.id)).toEqual([kept]);
  });

  test("should lock a user's project rows, their own and their groups', and say whether they still reach it", async () => {
    // Setup
    const { membershipService, transactionRunner, seed, orgId, projectId } = arrange();
    const direct = randomUUID();
    const viaGroup = randomUUID();
    const outsider = randomUUID();
    const groupId = randomUUID();
    await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId: direct } });
    await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { groupId } });
    await seed.groupMember({ groupId, userId: viaGroup });

    // Action
    const reaches = await transactionRunner.run(({ tx }) =>
      Promise.all(
        [direct, viaGroup, outsider].map((userId) =>
          membershipService.within(tx).lockUserProjectMemberships({ projectId, userId })
        )
      )
    );

    // Assert
    expect(reaches).toEqual([true, true, false]);
  });

  test("should find the scope's user members by id, ordered by id, with those added in its transaction", async () => {
    // Setup
    const { membershipService, transactionRunner, seed, orgId, orgScope } = arrange();
    const seeded = await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: randomUUID() } });
    const group = await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: randomUUID() } });
    const elsewhere = await seed.membership({
      scope: AccessScope.Organization,
      orgId: randomUUID(),
      actor: { userId: randomUUID() }
    });

    // Action
    const { addedId, found } = await transactionRunner.run(async ({ tx }) => {
      const memberships = membershipService.within(tx);
      const { added } = await memberships.addMembers({
        scope: orgScope,
        actors: [Actor.user(randomUUID())],
        roles: [{ role: "member", isTemporary: false }],
        customRoleIds: new Map()
      });
      const ids = [seeded.id, group.id, elsewhere.id, added[0].id];
      return {
        addedId: added[0].id,
        found: await memberships.findMembersByIds(orgScope, ids, { actorType: ActorType.USER })
      };
    });

    // Assert
    expect(found.map((membership) => membership.id)).toEqual([seeded.id, addedId].sort());
  });
});

describe("MembershipService.setProjectFavorites", () => {
  test("should pin only the projects the user directly belongs to, on its own org membership", async () => {
    // Setup
    const { membershipService, seed, orgId, projectId } = arrange();
    const userId = randomUUID();
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId } });
    await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId } });

    // Action
    const pinned = await membershipService.setProjectFavorites({
      orgId,
      userId,
      projectIds: [randomUUID(), projectId]
    });

    // Assert
    expect(pinned).toEqual([projectId]);
    expect(await membershipService.getProjectFavorites({ orgId, userId })).toEqual([projectId]);
  });

  test("should refuse a user who reaches the org only through a group, and keep nothing", async () => {
    // Setup
    const { membershipService, seed, orgId, projectId } = arrange();
    const userId = randomUUID();
    const group = await seed.group({ orgId });
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
    await seed.groupMember({ groupId: group.id, userId });

    // Action
    const result = membershipService.setProjectFavorites({ orgId, userId, projectIds: [projectId] });

    // Assert
    await expect(result).rejects.toThrow(
      "Project favorites can only be updated when you have direct membership in the organization."
    );
    expect(await membershipService.getProjectFavorites({ orgId, userId })).toEqual([]);
  });

  test("should refuse a user with no membership in the org", async () => {
    // Setup
    const { membershipService, orgId, projectId } = arrange();

    // Action
    const result = membershipService.setProjectFavorites({ orgId, userId: randomUUID(), projectIds: [projectId] });

    // Assert
    await expect(result).rejects.toThrow("User does not belong in the organization.");
  });
});

describe("MembershipService.getProjectFavorites", () => {
  test("should refuse a user whose only org membership is still an invitation", async () => {
    // Setup
    const { membershipService, membershipStore, orgScope, orgId } = arrange();
    const userId = randomUUID();
    await membershipStore.insert(
      Membership.create({
        scope: orgScope,
        actor: Actor.user(userId),
        roles: [{ role: OrgMembershipRole.Member, isTemporary: false }],
        customRoleIds: new Map(),
        status: OrgMembershipStatus.Invited
      })
    );

    // Action
    const result = membershipService.getProjectFavorites({ orgId, userId });

    // Assert
    await expect(result).rejects.toThrow("User does not belong in the organization.");
  });
});

describe("MembershipService.recordUserLogin", () => {
  test("should stamp the sign-in method on the user's own org membership", async () => {
    // Setup
    const { membershipService, membershipStore, seed, orgId } = arrange();
    const userId = randomUUID();
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId } });

    // Action
    await membershipService.recordUserLogin({ userId, orgId, authMethod: "email" });

    // Assert
    const [membership] = await membershipStore.listUserOrgMemberships(userId);
    expect(membership.lastLoginAuthMethod).toBe("email");
  });
});

describe("MembershipService.recordIdentityLogin", () => {
  test("should stamp the auth method on the identity's own org membership", async () => {
    // Setup
    const { membershipService, membershipStore, seed, orgId, orgScope } = arrange();
    const identityId = randomUUID();
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { identityId } });

    // Action
    await membershipService.recordIdentityLogin({ identityId, orgId, authMethod: "universal-auth" });

    // Assert
    const [membership] = await membershipStore.findByActors(orgScope, [Actor.identity(identityId)]);
    expect(membership.toJSON().lastLoginAuthMethod).toBe("universal-auth");
    expect(membership.toJSON().lastLoginTime).toBeInstanceOf(Date);
  });

  test("should stamp the project membership when the identity is project-managed", async () => {
    // Setup
    const { membershipService, membershipStore, seed, orgId, projectId, orgScope, projectScope } = arrange();
    const identityId = randomUUID();
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { identityId } });
    await seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { identityId } });

    // Action
    await membershipService.recordIdentityLogin({ identityId, orgId, projectId, authMethod: "oidc-auth" });

    // Assert
    const [projectRow] = await membershipStore.findByActors(projectScope, [Actor.identity(identityId)]);
    const [orgRow] = await membershipStore.findByActors(orgScope, [Actor.identity(identityId)]);
    expect(projectRow.toJSON().lastLoginAuthMethod).toBe("oidc-auth");
    expect(orgRow.toJSON().lastLoginAuthMethod ?? null).toBeNull();
  });
});

describe("MembershipService.acceptUserInvitation", () => {
  test("should accept the user's invited org membership", async () => {
    // Setup
    const { membershipService, membershipStore, seed, orgId, orgScope } = arrange();
    const userId = randomUUID();
    await seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      status: OrgMembershipStatus.Invited
    });

    // Action
    await membershipService.acceptUserInvitation({ userId, orgId, onlyIfInvited: true });

    // Assert
    const [membership] = await membershipStore.findByActors(orgScope, [Actor.user(userId)]);
    expect(membership.status).toBe(OrgMembershipStatus.Accepted);
  });
});

describe("MembershipService.getMembersByActors", () => {
  test("should return only the named actors' own memberships in the scope", async () => {
    // Setup
    const { membershipService, seed, orgId, orgScope } = arrange();
    const [member, outsider, elsewhere] = [randomUUID(), randomUUID(), randomUUID()];
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: member } });
    await seed.membership({ scope: AccessScope.Organization, orgId: randomUUID(), actor: { userId: elsewhere } });

    // Action
    const memberships = await membershipService.getMembersByActors(orgScope, [
      Actor.user(member),
      Actor.user(outsider),
      Actor.user(elsewhere)
    ]);

    // Assert
    expect(memberships.map((membership) => membership.actor.id)).toEqual([member]);
  });

  test("should return nothing for no actors", async () => {
    // Setup
    const { membershipService, orgScope } = arrange();

    // Action
    const memberships = await membershipService.getMembersByActors(orgScope, []);

    // Assert
    expect(memberships).toEqual([]);
  });
});

describe("MembershipService invitation reminders", () => {
  test("should list a pending invitation last sent over a week ago and record a resend", async () => {
    // Setup
    const { membershipService, membershipStore, seed, orgId, orgScope } = arrange();
    const userId = randomUUID();
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const membership = await seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { userId },
      status: OrgMembershipStatus.Invited,
      inviteEmail: "invited@example.com",
      lastInvitedAt: eightDaysAgo,
      createdAt: eightDaysAgo
    });

    // Action
    const due = await membershipService.listInvitationsDue();
    await membershipService.markInvited([membership.id]);

    // Assert
    expect(due).toEqual([{ membershipId: membership.id, orgId, userId, inviteEmail: "invited@example.com" }]);
    const [after] = await membershipStore.findByActors(orgScope, [Actor.user(userId)]);
    expect(new Date(after.toJSON().lastInvitedAt!).getTime()).toBeGreaterThan(eightDaysAgo.getTime());
    expect(await membershipService.listInvitationsDue()).toEqual([]);
  });
});

describe("MembershipService.findUsersWithActiveOrgAccess", () => {
  test("should count an active direct membership or an active group's, not an inactive direct one", async () => {
    // Setup
    const { membershipService, seed, orgId } = arrange();
    const [direct, inactive, viaGroup, outsider] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: direct } });
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId: inactive }, isActive: false });
    const group = await seed.group({ orgId });
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
    await seed.groupMember({ groupId: group.id, userId: viaGroup });

    // Action
    const withAccess = await membershipService.findUsersWithActiveOrgAccess(orgId, [
      direct,
      inactive,
      viaGroup,
      outsider
    ]);

    // Assert
    expect([...withAccess].sort()).toEqual([direct, viaGroup].sort());
  });
});
