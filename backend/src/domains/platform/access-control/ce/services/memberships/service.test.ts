import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";

import { TMembershipScope } from "../../models/membership";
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
});
