import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipStatus, ProjectMembershipRole, ProjectType } from "@app/db/schemas";

import { buildAccessControl } from "../../testing/build-access-control";
import { PAST } from "../../testing/grant-fixture";
import { TInMemoryProjectRow } from "../../testing/in-memory-membership-store";

const arrange = () => {
  const built = buildAccessControl();
  const projects = new Map<string, TInMemoryProjectRow>();
  built.membershipStore.useProjects(() => [...projects.values()]);
  const orgId = randomUUID();
  const newProject = (inOrgId = orgId, deleteAfter: Date | null = null) => {
    const id = randomUUID();
    projects.set(id, { id, orgId: inOrgId, name: `project-${id}`, type: ProjectType.SecretManager, deleteAfter });
    return id;
  };
  const projectId = newProject();
  const newUser = () => randomUUID();
  const orgMember = (
    userId: string,
    { isActive = true, status = OrgMembershipStatus.Accepted }: { isActive?: boolean; status?: string } = {}
  ) => built.seed.membership({ scope: AccessScope.Organization, orgId, actor: { userId }, isActive, status });
  const projectMember = (
    actor: { userId: string } | { groupId: string },
    roles?: { role: string; temporaryAccessEndTime?: Date }[]
  ) => built.seed.membership({ scope: AccessScope.Project, orgId, projectId, actor, roles });
  const inTransaction = <T>(work: (tx: Parameters<typeof built.membershipService.within>[0]) => Promise<T>) =>
    built.transactionRunner.run(({ tx }) => work(tx));
  return { ...built, orgId, projectId, newProject, newUser, orgMember, projectMember, inTransaction };
};

describe("MembershipService.findPrincipalsInScopes", () => {
  test("should keep only users whose own org row is active and accepted", async () => {
    // Setup
    const { membershipService, seed, orgId, newUser, orgMember } = arrange();
    const [active, deactivated, invited, groupOnly, outsider] = [newUser(), newUser(), newUser(), newUser(), newUser()];
    await orgMember(active);
    await orgMember(deactivated, { isActive: false });
    await orgMember(invited, { status: OrgMembershipStatus.Invited });
    const group = await seed.group({ orgId });
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
    await seed.groupMember({ groupId: group.id, userId: groupOnly });

    // Action
    const [reach] = await membershipService.findPrincipalsInScopes({
      scopes: [{ orgId, projectId: null, userIds: [active, deactivated, invited, groupOnly, outsider], groupIds: [] }]
    });

    // Assert
    expect(reach.userIds).toEqual(new Set([active]));
  });

  test("should drop a deactivated user who still holds a project membership", async () => {
    // Setup
    const { membershipService, orgId, projectId, newUser, orgMember, projectMember } = arrange();
    const [active, deactivated] = [newUser(), newUser()];
    await orgMember(active);
    await orgMember(deactivated, { isActive: false });
    await projectMember({ userId: active });
    await projectMember({ userId: deactivated });

    // Action
    const [reach] = await membershipService.findPrincipalsInScopes({
      scopes: [{ orgId, projectId, userIds: [active, deactivated], groupIds: [] }]
    });

    // Assert
    expect(reach.userIds).toEqual(new Set([active]));
  });

  test("should keep users reaching the project through a group, whatever the group membership's isPending", async () => {
    // Setup
    const { membershipService, seed, orgId, projectId, newUser, orgMember, projectMember } = arrange();
    const [viaGroup, pendingInGroup, orgOnly] = [newUser(), newUser(), newUser()];
    for (const userId of [viaGroup, pendingInGroup, orgOnly]) {
      // eslint-disable-next-line no-await-in-loop
      await orgMember(userId);
    }
    const [group, groupOutside] = [await seed.group({ orgId }), await seed.group({ orgId })];
    await projectMember({ groupId: group.id });
    await seed.groupMember({ groupId: group.id, userId: viaGroup });
    await seed.groupMember({ groupId: group.id, userId: pendingInGroup, isPending: true });

    // Action
    const [reach] = await membershipService.findPrincipalsInScopes({
      scopes: [
        { orgId, projectId, userIds: [viaGroup, pendingInGroup, orgOnly], groupIds: [group.id, groupOutside.id] }
      ]
    });

    // Assert
    expect(reach.userIds).toEqual(new Set([viaGroup, pendingInGroup]));
    expect(reach.groupIds).toEqual(new Set([group.id]));
  });

  test("should keep users whose project access is temporary, running or expired, since roles are not read", async () => {
    // Setup
    const { membershipService, orgId, projectId, newUser, orgMember, projectMember } = arrange();
    const [running, expired] = [newUser(), newUser()];
    await orgMember(running);
    await orgMember(expired);
    await projectMember({ userId: running }, [
      { role: ProjectMembershipRole.Member, temporaryAccessEndTime: new Date(Date.now() + 60_000) }
    ]);
    await projectMember({ userId: expired }, [{ role: ProjectMembershipRole.Member, temporaryAccessEndTime: PAST() }]);

    // Action
    const [reach] = await membershipService.findPrincipalsInScopes({
      scopes: [{ orgId, projectId, userIds: [running, expired], groupIds: [] }]
    });

    // Assert
    expect(reach.userIds).toEqual(new Set([running, expired]));
  });

  test("should still reach members of a project scheduled for deletion, since it can be restored", async () => {
    // Setup
    const { membershipService, seed, orgId, newProject, newUser, orgMember } = arrange();
    const deleting = newProject(orgId, new Date(Date.now() + 60_000));
    const userId = newUser();
    await orgMember(userId);
    await seed.membership({ scope: AccessScope.Project, orgId, projectId: deleting, actor: { userId } });

    // Action
    const [reach] = await membershipService.findPrincipalsInScopes({
      scopes: [{ orgId, projectId: deleting, userIds: [userId], groupIds: [] }]
    });

    // Assert
    expect(reach.userIds).toEqual(new Set([userId]));
  });

  test("should drop a group on the org scope that another org owns, even when linked into this org", async () => {
    // Setup
    const { membershipService, seed, orgId } = arrange();
    const own = await seed.group({ orgId });
    const rootGroup = await seed.group({ orgId: randomUUID() });
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: rootGroup.id } });

    // Action
    const [reach] = await membershipService.findPrincipalsInScopes({
      scopes: [{ orgId, projectId: null, userIds: [], groupIds: [own.id, rootGroup.id] }]
    });

    // Assert
    expect(reach.groupIds).toEqual(new Set([own.id]));
  });

  test("should answer several scopes in one call, each judged on its own", async () => {
    // Setup
    const { membershipService, orgId, projectId, newProject, newUser, orgMember, projectMember } = arrange();
    const otherProjectId = newProject();
    const [inProject, orgOnly] = [newUser(), newUser()];
    await orgMember(inProject);
    await orgMember(orgOnly);
    await projectMember({ userId: inProject });
    const userIds = [inProject, orgOnly];

    // Action
    const reach = await membershipService.findPrincipalsInScopes({
      scopes: [
        { orgId, projectId: null, userIds, groupIds: [] },
        { orgId, projectId, userIds, groupIds: [] },
        { orgId, projectId: otherProjectId, userIds, groupIds: [] }
      ]
    });

    // Assert
    expect(reach.map((entry) => [entry.projectId, entry.userIds])).toEqual([
      [null, new Set([inProject, orgOnly])],
      [projectId, new Set([inProject])],
      [otherProjectId, new Set()]
    ]);
  });

  test("should return nothing for no scopes and empty sets for a scope without principals", async () => {
    // Setup
    const { membershipService, orgId } = arrange();

    // Action
    const none = await membershipService.findPrincipalsInScopes({ scopes: [] });
    const empty = await membershipService.findPrincipalsInScopes({
      scopes: [{ orgId, projectId: null, userIds: [], groupIds: [] }]
    });

    // Assert
    expect(none).toEqual([]);
    expect(empty).toEqual([{ orgId, projectId: null, userIds: new Set(), groupIds: new Set() }]);
  });

  test("should see a removal made earlier in the caller's transaction through within", async () => {
    // Setup
    const { membershipService, orgId, newUser, orgMember, inTransaction } = arrange();
    const userId = newUser();
    await orgMember(userId);

    // Action
    const [reach] = await inTransaction(async (tx) => {
      const memberships = membershipService.within(tx);
      await memberships.removeAllInScope({ scope: AccessScope.Organization, orgId });
      return memberships.findPrincipalsInScopes({
        scopes: [{ orgId, projectId: null, userIds: [userId], groupIds: [] }]
      });
    });

    // Assert
    expect(reach.userIds).toEqual(new Set());
  });
});

const account = (userId: string, { isAccepted = true } = {}) => ({ userId, isAccepted });

describe("MembershipService.findUsersWithAcceptedOrgAccess", () => {
  test("should let the user's own row decide: active and accepted only", async () => {
    // Setup
    const { membershipService, seed, orgId, newUser, orgMember } = arrange();
    const [active, deactivated, invited] = [newUser(), newUser(), newUser()];
    await orgMember(active);
    await orgMember(deactivated, { isActive: false });
    await orgMember(invited, { status: OrgMembershipStatus.Invited });
    const group = await seed.group({ orgId });
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
    for (const userId of [deactivated, invited]) {
      // eslint-disable-next-line no-await-in-loop
      await seed.groupMember({ groupId: group.id, userId });
    }

    // Action
    const withAccess = await membershipService.findUsersWithAcceptedOrgAccess(
      orgId,
      [active, deactivated, invited].map((userId) => account(userId))
    );

    // Assert
    expect(withAccess).toEqual(new Set([active]));
  });

  test("should let a user without an own row in through an active group, if their account finished signup", async () => {
    // Setup
    const { membershipService, seed, orgId, newUser } = arrange();
    const [viaGroup, unaccepted, viaInactiveGroup, outsider] = [newUser(), newUser(), newUser(), newUser()];
    const [group, inactiveGroup] = [await seed.group({ orgId: randomUUID() }), await seed.group({ orgId })];
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
    await seed.membership({
      scope: AccessScope.Organization,
      orgId,
      actor: { groupId: inactiveGroup.id },
      isActive: false
    });
    await seed.groupMember({ groupId: group.id, userId: viaGroup });
    await seed.groupMember({ groupId: group.id, userId: unaccepted });
    await seed.groupMember({ groupId: inactiveGroup.id, userId: viaInactiveGroup });

    // Action
    const withAccess = await membershipService.findUsersWithAcceptedOrgAccess(orgId, [
      account(viaGroup),
      account(unaccepted, { isAccepted: false }),
      account(viaInactiveGroup),
      account(outsider)
    ]);

    // Assert
    expect(withAccess).toEqual(new Set([viaGroup]));
  });

  test("should differ from findUsersWithActiveOrgAccess on an invited own row and an unaccepted group-only account", async () => {
    // Setup
    const { membershipService, seed, orgId, newUser, orgMember } = arrange();
    const [invited, unaccepted] = [newUser(), newUser()];
    await orgMember(invited, { status: OrgMembershipStatus.Invited });
    const group = await seed.group({ orgId });
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
    await seed.groupMember({ groupId: group.id, userId: unaccepted });

    // Action
    const general = await membershipService.findUsersWithActiveOrgAccess(orgId, [invited, unaccepted]);
    const accepted = await membershipService.findUsersWithAcceptedOrgAccess(orgId, [
      account(invited),
      account(unaccepted, { isAccepted: false })
    ]);

    // Assert
    expect(general).toEqual(new Set([invited, unaccepted]));
    expect(accepted).toEqual(new Set());
  });

  test("should return an empty set for no accounts", async () => {
    // Setup
    const { membershipService, orgId } = arrange();

    // Action
    const withAccess = await membershipService.findUsersWithAcceptedOrgAccess(orgId, []);

    // Assert
    expect(withAccess).toEqual(new Set());
  });
});
