import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipStatus, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";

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

describe("MembershipService.findPrincipalsStillReaching", () => {
  test("should keep users with an org row in any state, deactivated and invited included", async () => {
    // Setup
    const { membershipService, orgId, newUser, orgMember } = arrange();
    const [active, deactivated, invited, outsider] = [newUser(), newUser(), newUser(), newUser()];
    await orgMember(active);
    await orgMember(deactivated, { isActive: false });
    await orgMember(invited, { status: OrgMembershipStatus.Invited });

    // Action
    const [reach] = await membershipService.findPrincipalsStillReaching({
      scopes: [{ orgId, projectId: null, userIds: [active, deactivated, invited, outsider], groupIds: [] }]
    });

    // Assert
    expect(reach.userIds).toEqual(new Set([active, deactivated, invited]));
  });

  test("should keep a user reaching the project only through a group, unless the group membership is pending", async () => {
    // Setup
    const { membershipService, seed, orgId, projectId, newUser, orgMember, projectMember } = arrange();
    const [viaGroup, pendingInGroup] = [newUser(), newUser()];
    await orgMember(viaGroup);
    await orgMember(pendingInGroup);
    const group = await seed.group({ orgId });
    await projectMember({ groupId: group.id });
    await seed.groupMember({ groupId: group.id, userId: viaGroup });
    await seed.groupMember({ groupId: group.id, userId: pendingInGroup, isPending: true });

    // Action
    const [reach] = await membershipService.findPrincipalsStillReaching({
      scopes: [{ orgId, projectId, userIds: [viaGroup, pendingInGroup], groupIds: [group.id] }]
    });

    // Assert
    expect(reach.userIds).toEqual(new Set([viaGroup]));
    expect(reach.groupIds).toEqual(new Set([group.id]));
  });

  test("should drop a group on the org scope that another org owns, even when linked into this org", async () => {
    // Setup
    const { membershipService, seed, orgId } = arrange();
    const own = await seed.group({ orgId });
    const rootGroup = await seed.group({ orgId: randomUUID() });
    await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: rootGroup.id } });

    // Action
    const [reach] = await membershipService.findPrincipalsStillReaching({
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
    const reach = await membershipService.findPrincipalsStillReaching({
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
    const none = await membershipService.findPrincipalsStillReaching({ scopes: [] });
    const empty = await membershipService.findPrincipalsStillReaching({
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
      return memberships.findPrincipalsStillReaching({
        scopes: [{ orgId, projectId: null, userIds: [userId], groupIds: [] }]
      });
    });

    // Assert
    expect(reach.userIds).toEqual(new Set());
  });
});

describe("MembershipService.findPrincipalsInAlertScope", () => {
  test("should drop a deactivated and an invited org member at the org scope", async () => {
    // Setup
    const { membershipService, orgId, newUser, orgMember } = arrange();
    const [active, deactivated, invited, outsider] = [newUser(), newUser(), newUser(), newUser()];
    await orgMember(active);
    await orgMember(deactivated, { isActive: false });
    await orgMember(invited, { status: OrgMembershipStatus.Invited });

    // Action
    const inScope = await membershipService.findPrincipalsInAlertScope({
      orgId,
      projectId: null,
      userIds: [active, deactivated, invited, outsider],
      groupIds: []
    });

    // Assert
    expect(inScope.userIds).toEqual(new Set([active]));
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
    const inScope = await membershipService.findPrincipalsInAlertScope({
      orgId,
      projectId,
      userIds: [active, deactivated],
      groupIds: []
    });

    // Assert
    expect(inScope.userIds).toEqual(new Set([active]));
  });

  test("should keep users reaching the project through a group, pending group members included", async () => {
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
    const inScope = await membershipService.findPrincipalsInAlertScope({
      orgId,
      projectId,
      userIds: [viaGroup, pendingInGroup, orgOnly],
      groupIds: [group.id, groupOutside.id]
    });

    // Assert
    expect(inScope).toEqual({ userIds: new Set([viaGroup, pendingInGroup]), groupIds: new Set([group.id]) });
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
    const inScope = await membershipService.findPrincipalsInAlertScope({
      orgId,
      projectId,
      userIds: [running, expired],
      groupIds: []
    });

    // Assert
    expect(inScope.userIds).toEqual(new Set([running, expired]));
  });

  test("should reach no one in a project scheduled for deletion", async () => {
    // Setup
    const { membershipService, seed, orgId, newProject, newUser, orgMember } = arrange();
    const deleting = newProject(orgId, new Date(Date.now() + 60_000));
    const userId = newUser();
    await orgMember(userId);
    await seed.membership({ scope: AccessScope.Project, orgId, projectId: deleting, actor: { userId } });

    // Action
    const inScope = await membershipService.findPrincipalsInAlertScope({
      orgId,
      projectId: deleting,
      userIds: [userId],
      groupIds: []
    });

    // Assert
    expect(inScope).toEqual({ userIds: new Set(), groupIds: new Set() });
  });

  test("should keep only the org's own groups when checkGroupsInOrg is set, and pass groups through otherwise", async () => {
    // Setup
    const { membershipService, seed, orgId } = arrange();
    const own = await seed.group({ orgId });
    const otherOrgGroup = await seed.group({ orgId: randomUUID() });
    const groupIds = [own.id, otherOrgGroup.id];

    // Action
    const checked = await membershipService.findPrincipalsInAlertScope({
      orgId,
      projectId: null,
      userIds: [],
      groupIds,
      checkGroupsInOrg: true
    });
    const trusted = await membershipService.findPrincipalsInAlertScope({
      orgId,
      projectId: null,
      userIds: [],
      groupIds
    });

    // Assert
    expect(checked.groupIds).toEqual(new Set([own.id]));
    expect(trusted.groupIds).toEqual(new Set(groupIds));
  });

  test("should return empty sets for no principals, in the pool and in a transaction", async () => {
    // Setup
    const { membershipService, orgId, projectId, inTransaction } = arrange();
    const input = { orgId, projectId, userIds: [], groupIds: [] };

    // Action
    const pooled = await membershipService.findPrincipalsInAlertScope(input);
    const inTx = await inTransaction(async (tx) => membershipService.within(tx).findPrincipalsInAlertScope(input));

    // Assert
    expect(pooled).toEqual({ userIds: new Set(), groupIds: new Set() });
    expect(inTx).toEqual({ userIds: new Set(), groupIds: new Set() });
  });
});

const account = (userId: string, { isAccepted = true, isGhost = false } = {}) => ({ userId, isAccepted, isGhost });

describe("MembershipService.findUsersWithAlertOrgAccess", () => {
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
    const withAccess = await membershipService.findUsersWithAlertOrgAccess(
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
    const withAccess = await membershipService.findUsersWithAlertOrgAccess(orgId, [
      account(viaGroup),
      account(unaccepted, { isAccepted: false }),
      account(viaInactiveGroup),
      account(outsider)
    ]);

    // Assert
    expect(withAccess).toEqual(new Set([viaGroup]));
  });

  test("should judge a ghost by the fallback, where its active row counts whatever its status if the account is accepted", async () => {
    // Setup
    const { membershipService, orgId, newUser, orgMember } = arrange();
    const [acceptedGhost, unacceptedGhost, deactivatedGhost] = [newUser(), newUser(), newUser()];
    await orgMember(acceptedGhost, { status: OrgMembershipStatus.Invited });
    await orgMember(unacceptedGhost);
    await orgMember(deactivatedGhost, { isActive: false });

    // Action
    const withAccess = await membershipService.findUsersWithAlertOrgAccess(orgId, [
      account(acceptedGhost, { isGhost: true }),
      account(unacceptedGhost, { isGhost: true, isAccepted: false }),
      account(deactivatedGhost, { isGhost: true })
    ]);

    // Assert
    expect(withAccess).toEqual(new Set([acceptedGhost]));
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
    const forAlerts = await membershipService.findUsersWithAlertOrgAccess(orgId, [
      account(invited),
      account(unaccepted, { isAccepted: false })
    ]);

    // Assert
    expect(general).toEqual(new Set([invited, unaccepted]));
    expect(forAlerts).toEqual(new Set());
  });

  test("should read in the caller's transaction through within, and return an empty set for no accounts", async () => {
    // Setup
    const { membershipService, orgId, newUser, inTransaction } = arrange();
    const userId = newUser();

    // Action
    const pooled = await membershipService.findUsersWithAlertOrgAccess(orgId, []);
    const inTx = await inTransaction(async (tx) => {
      const memberships = membershipService.within(tx);
      await memberships.addMembers({
        scope: { scope: AccessScope.Organization, orgId },
        actors: [Actor.user(userId)],
        roles: [{ role: "member", isTemporary: false }],
        customRoleIds: new Map(),
        status: OrgMembershipStatus.Accepted
      });
      return memberships.findUsersWithAlertOrgAccess(orgId, [account(userId)]);
    });

    // Assert
    expect(pooled).toEqual(new Set());
    expect(inTx).toEqual(new Set([userId]));
  });
});
