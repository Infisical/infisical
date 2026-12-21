import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { AccessScope, OrgMembershipStatus, ProjectMembershipRole } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { TInMemoryProjectRow } from "@app/domains/platform/access-control/ce/testing/in-memory-membership-store";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";
import { TUserRecord } from "@app/domains/platform/user-accounts/ce/module";

import { TChannelRecipientRecord } from "../../models/channel-recipients";
import { AlertChannelType, AlertPrincipalType } from "../../models/enums";
import { alert as alertRecord, alertChannel } from "../../testing/alert-fixture";
import { buildUserDirectory } from "../../testing/alert-services-fixture";
import { InMemoryAlertingStores } from "../../testing/in-memory-alerting-stores";
import { TAlertApprovers } from "../dependencies";
import { AlertRecipientService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

type TRole = { role: string; temporaryAccessEndTime?: Date };

const user = (id: string = randomUUID()): TChannelRecipientRecord => ({
  principalType: AlertPrincipalType.User,
  principalId: id
});
const group = (id: string): TChannelRecipientRecord => ({ principalType: AlertPrincipalType.Group, principalId: id });
const email = (address: string): TChannelRecipientRecord => ({
  principalType: AlertPrincipalType.Email,
  principalId: address
});
const projectMembers = (projectId: string): TChannelRecipientRecord => ({
  principalType: AlertPrincipalType.ProjectMembers,
  principalId: projectId
});
const projectAdmins = (projectId: string): TChannelRecipientRecord => ({
  principalType: AlertPrincipalType.ProjectAdmins,
  principalId: projectId
});
const approvers = (projectId: string): TChannelRecipientRecord => ({
  principalType: AlertPrincipalType.Approvers,
  principalId: projectId
});

// Access Control in memory, with one project in the org, and a user directory beside it.
const buildWorld = () => {
  const orgId = randomUUID();
  const projectId = randomUUID();
  const ac = buildAccessControl();
  const projects: TInMemoryProjectRow[] = [{ id: projectId, orgId, name: "project", type: "secret-manager" }];
  ac.membershipStore.useProjects(() => projects);

  const verifiedDomains: string[] = [];
  let clock = Date.now();
  const stores = new InMemoryAlertingStores();
  const { userService, addAccount } = buildUserDirectory(ac);
  const emailDomainService = { listVerifiedDomains: async () => verifiedDomains };
  const projectsService = new FakeProjectsService();
  projectsService.listLiveProjectIds = async (ids) =>
    new Set(ids.filter((id) => projects.some((project) => project.id === id && !project.deleteAfter)));
  const service = new AlertRecipientService(
    stores.transactionRunner,
    stores.alertChannelStore,
    userService,
    ac.membershipService,
    ac.groupMemberService,
    emailDomainService,
    projectsService,
    stores.alertRecipientSweepCursorCache,
    () => new Date(clock)
  );

  const addUser = (overrides: Partial<TUserRecord> = {}) => addAccount(overrides).id;

  const orgMember = async (
    userId: string,
    { isActive = true, status = OrgMembershipStatus.Accepted, inOrg = orgId } = {}
  ) => {
    await ac.seed.membership({ scope: AccessScope.Organization, orgId: inOrg, actor: { userId }, isActive, status });
  };

  const projectMember = async (userId: string, roles: TRole[] = [{ role: ProjectMembershipRole.Member }]) => {
    await ac.seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { userId }, roles });
  };

  // A user with an active, accepted org row; with `project`, also a direct project member holding those roles.
  const member = async (
    overrides: Partial<TUserRecord> = {},
    { project, org = true }: { project?: TRole[]; org?: boolean } = {}
  ) => {
    const userId = addUser(overrides);
    if (org) await orgMember(userId);
    if (project) await projectMember(userId, project);
    return userId;
  };

  const addGroup = async (
    userIds: string[],
    { inProject = false, groupOrgId = orgId, pending = [] as string[] } = {}
  ) => {
    const row = await ac.seed.group({ orgId: groupOrgId });
    await Promise.all(
      userIds.map((userId) => ac.seed.groupMember({ groupId: row.id, userId, isPending: pending.includes(userId) }))
    );
    if (inProject) {
      await ac.seed.membership({ scope: AccessScope.Project, orgId, projectId, actor: { groupId: row.id } });
    }
    return row.id;
  };

  const removeFromProject = (actorColumn: "actorUserId" | "actorGroupId", id: string) => {
    [...ac.grantStore.rows.memberships.values()]
      .filter((row) => row.scope === AccessScope.Project && row[actorColumn] === id)
      .forEach((row) => ac.grantStore.rows.memberships.delete(row.id));
  };

  const deleteGroup = (groupId: string) => {
    removeFromProject("actorGroupId", groupId);
    ac.grantStore.rows.groups.delete(groupId);
    [...ac.grantStore.rows.userGroupMembers.values()]
      .filter((row) => row.groupId === groupId)
      .forEach((row) => ac.grantStore.rows.userGroupMembers.delete(row.id));
  };

  // A channel attached to an alert, as the alert API would have stored it.
  const storeChannel = async (
    recipients: TChannelRecipientRecord[],
    { inProject = true, channelOrgId = orgId }: { inProject?: boolean; channelOrgId?: string } = {}
  ) => {
    const channel = alertChannel({
      orgId: channelOrgId,
      projectId: inProject ? projectId : null,
      channelType: AlertChannelType.Email,
      recipients
    });
    await stores.transactionRunner.run(async ({ stores: txStores }) => {
      const created = await txStores.alertStore.create(
        alertRecord({ orgId: channelOrgId, projectId: inProject ? projectId : null, channelIds: [channel.id] })
      );
      await txStores.alertChannelStore.create(channel, created.id);
    });
    return channel.id;
  };

  const inTransaction = <T>(work: (tx: ReturnType<AlertRecipientService["within"]>) => Promise<T>) =>
    stores.transactionRunner.run(({ tx }) => work(service.within(tx)));

  const resolve = async (
    recipients: TChannelRecipientRecord[],
    scope: { projectId?: string | null; approvers?: TAlertApprovers } = {}
  ) =>
    (
      (await service.resolveMany(new Map([["c1", recipients]]), { orgId, projectId: null, ...scope })).get("c1") ?? []
    ).map((recipient) => recipient.email);

  return {
    orgId,
    projectId,
    projects,
    ac,
    stores,
    service,
    userService,
    emailDomainService,
    projectsService,
    verifiedDomains,
    addUser,
    orgMember,
    member,
    projectMember,
    addGroup,
    removeFromProject,
    deleteGroup,
    storeChannel,
    inTransaction,
    resolve,
    advanceClock: (ms: number) => {
      clock += ms;
    }
  };
};

const emailOf = (id: string) => `${id}@example.com`;
const sorted = (values: string[]) => [...values].sort();

describe("alert recipient resolver: send-time scope re-check", () => {
  test("org scope: drops a user no longer in the org, keeps current members", async () => {
    const w = buildWorld();
    const u1 = await w.member();
    const u2 = w.addUser();

    expect(await w.resolve([user(u1), user(u2)])).toEqual([emailOf(u1)]);
  });

  test("project scope: resolves no named users or groups in a project awaiting deletion", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const g1 = await w.addGroup([await w.member()], { inProject: true });
    w.projects[0].deleteAfter = new Date(Date.now() + 60_000);

    expect(await w.resolve([user(u1), group(g1)], { projectId: w.projectId })).toEqual([]);
  });

  test("project scope: expands a project group and drops a user with no project access", async () => {
    const w = buildWorld();
    const [u1, u3] = [await w.member(), await w.member()];
    const g1 = await w.addGroup([u1], { inProject: true });

    expect(await w.resolve([group(g1), user(u3)], { projectId: w.projectId })).toEqual([emailOf(u1)]);
  });

  test("project scope: a group removed from the project stops expanding, even for members who keep access", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const u2 = await w.member();
    const g1 = await w.addGroup([u1]);
    const g2 = await w.addGroup([u2], { inProject: true });

    expect(await w.resolve([group(g1), group(g2)], { projectId: w.projectId })).toEqual([emailOf(u2)]);
  });

  test("project scope: a user recipient is unaffected by their group losing project membership", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const g1 = await w.addGroup([u1]);

    expect(await w.resolve([group(g1), user(u1)], { projectId: w.projectId })).toEqual([emailOf(u1)]);
  });

  test("org scope: drops a deactivated user and a user who never accepted their invite", async () => {
    const w = buildWorld();
    const u1 = await w.member();
    const u2 = w.addUser();
    await w.orgMember(u2, { isActive: false });
    const u3 = w.addUser();
    await w.orgMember(u3, { status: OrgMembershipStatus.Invited });

    expect(await w.resolve([user(u1), user(u2), user(u3)])).toEqual([emailOf(u1)]);
  });

  test("project scope: drops a deactivated user who still holds a project membership", async () => {
    const w = buildWorld();
    const u1 = await w.member();
    const u2 = w.addUser();
    await w.orgMember(u2, { isActive: false });
    await w.projectMember(u2);
    const g1 = await w.addGroup([u1, u2], { inProject: true });

    expect(await w.resolve([group(g1), user(u2)], { projectId: w.projectId })).toEqual([emailOf(u1)]);
  });

  test("org scope: groups still expand, since a group cannot leave its own org", async () => {
    const w = buildWorld();
    const u1 = await w.member();
    const u2 = w.addUser();
    const g1 = await w.addGroup([u1, u2]);

    expect(await w.resolve([group(g1)])).toEqual([emailOf(u1)]);
  });

  test("drops a plain email whose domain is no longer verified", async () => {
    const w = buildWorld();
    w.verifiedDomains.push("verified.example.com");

    expect(await w.resolve([email("ops@verified.example.com"), email("ops@withdrawn.example.com")])).toEqual([
      "ops@verified.example.com"
    ]);
  });

  test("drops ghost users, and emails a user once when also listed by address", async () => {
    const w = buildWorld();
    w.verifiedDomains.push("example.com");
    const u1 = await w.member();
    const ghost = await w.member({ isGhost: true });

    expect(await w.resolve([user(u1), user(ghost), email(emailOf(u1).toUpperCase())])).toEqual([emailOf(u1)]);
  });
});

describe("alert recipient resolver: all project members", () => {
  test("expands to the project's current members", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const u2 = await w.member({}, { project: [{ role: ProjectMembershipRole.Admin }] });

    expect(sorted(await w.resolve([projectMembers(w.projectId)], { projectId: w.projectId }))).toEqual(
      sorted([emailOf(u1), emailOf(u2)])
    );
  });

  test("includes members who are in the project only through a group, pending ones too", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const u2 = await w.member();
    const u3 = await w.member();
    await w.addGroup([u1, u2, u3], { inProject: true, pending: [u3] });

    expect(sorted(await w.resolve([projectMembers(w.projectId)], { projectId: w.projectId }))).toEqual(
      sorted([emailOf(u1), emailOf(u2), emailOf(u3)])
    );
  });

  test("leaves out a direct membership with no role assignment", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    await w.member({}, { project: [] });

    expect(await w.resolve([projectMembers(w.projectId)], { projectId: w.projectId })).toEqual([emailOf(u1)]);
  });

  test("still drops members whose org membership was deactivated or never accepted", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const u2 = w.addUser();
    await w.orgMember(u2, { isActive: false });
    await w.projectMember(u2);
    const u3 = w.addUser();
    await w.orgMember(u3, { status: OrgMembershipStatus.Invited });
    await w.projectMember(u3);

    expect(await w.resolve([projectMembers(w.projectId)], { projectId: w.projectId })).toEqual([emailOf(u1)]);
  });

  test("ignores a project members recipient that names another project", async () => {
    const w = buildWorld();
    await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });

    expect(await w.resolve([projectMembers(randomUUID())], { projectId: w.projectId })).toEqual([]);
  });

  test("emails a user once when listed directly and through project members", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });

    expect(await w.resolve([user(u1), projectMembers(w.projectId)], { projectId: w.projectId })).toEqual([emailOf(u1)]);
  });
});

describe("alert recipient resolver: project admins", () => {
  test("expands to the project's admins and skips other members", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Admin }] });
    await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });

    expect(await w.resolve([projectAdmins(w.projectId)], { projectId: w.projectId })).toEqual([emailOf(u1)]);
  });

  test("leaves out users who are admins only through a group, as the rotation failure email did", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Admin }] });
    const u2 = await w.member();
    const g1 = await w.addGroup([u2]);
    await w.ac.seed.membership({
      scope: AccessScope.Project,
      orgId: w.orgId,
      projectId: w.projectId,
      actor: { groupId: g1 },
      roles: [{ role: ProjectMembershipRole.Admin }]
    });

    expect(await w.resolve([projectAdmins(w.projectId)], { projectId: w.projectId })).toEqual([emailOf(u1)]);
  });

  test("skips an admin whose temporary access has ended, keeps one whose access is still running", async () => {
    const w = buildWorld();
    await w.member(
      {},
      { project: [{ role: ProjectMembershipRole.Admin, temporaryAccessEndTime: new Date(Date.now() - 60_000) }] }
    );
    const u2 = await w.member(
      {},
      { project: [{ role: ProjectMembershipRole.Admin, temporaryAccessEndTime: new Date(Date.now() + 60_000) }] }
    );

    expect(await w.resolve([projectAdmins(w.projectId)], { projectId: w.projectId })).toEqual([emailOf(u2)]);
  });

  test("ignores a project admins recipient that names another project", async () => {
    const w = buildWorld();
    await w.member({}, { project: [{ role: ProjectMembershipRole.Admin }] });

    expect(await w.resolve([projectAdmins(randomUUID())], { projectId: w.projectId })).toEqual([]);
  });
});

describe("alert recipient resolver: approvers", () => {
  test("expands the approvers the provider names, groups included, and drops those outside the project", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const u2 = await w.member();
    const g1 = await w.addGroup([u2], { inProject: true });
    const u3 = await w.member();

    const resolved = await w.resolve([approvers(w.projectId)], {
      projectId: w.projectId,
      approvers: { userIds: [u1, u3], groupIds: [g1] }
    });

    expect(sorted(resolved)).toEqual(sorted([emailOf(u1), emailOf(u2)]));
  });

  test("reaches no one when the provider names no approvers", async () => {
    const w = buildWorld();
    await w.member({}, { project: [{ role: ProjectMembershipRole.Admin }] });

    expect(await w.resolve([approvers(w.projectId)], { projectId: w.projectId })).toEqual([]);
  });

  test("ignores an approvers recipient that names another project", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });

    expect(
      await w.resolve([approvers(randomUUID())], { projectId: w.projectId, approvers: { userIds: [u1], groupIds: [] } })
    ).toEqual([]);
  });

  test("leaves a channel that doesn't name approvers unchanged", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const u2 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });

    expect(await w.resolve([user(u1)], { projectId: w.projectId, approvers: { userIds: [u2], groupIds: [] } })).toEqual(
      [emailOf(u1)]
    );
  });
});

describe("alert recipient resolver: read source", () => {
  test("reads every access check from the primary", async () => {
    const w = buildWorld();
    const direct = await w.member({}, { project: [{ role: ProjectMembershipRole.Admin }] });
    const viaGroup = await w.member();
    const groupId = await w.addGroup([viaGroup], { inProject: true });
    const spies = [
      vi.spyOn(w.userService, "listUsersByIds"),
      vi.spyOn(w.emailDomainService, "listVerifiedDomains"),
      vi.spyOn(w.projectsService, "listLiveProjectIds"),
      vi.spyOn(w.ac.membershipService, "listMembers"),
      vi.spyOn(w.ac.membershipService, "findPrincipalsInScopes"),
      vi.spyOn(w.ac.membershipService, "findUsersWithAcceptedOrgAccess"),
      vi.spyOn(w.ac.groupMemberService, "listUserIdsByGroupIds")
    ];

    await w.service.resolveMany(
      new Map([
        [
          "c1",
          [
            user(direct),
            group(groupId),
            email("a@example.com"),
            projectMembers(w.projectId),
            projectAdmins(w.projectId),
            approvers(w.projectId)
          ]
        ]
      ]),
      { orgId: w.orgId, projectId: w.projectId, approvers: { userIds: [direct], groupIds: [groupId] } }
    );

    spies.forEach((spy) => {
      expect(spy).toHaveBeenCalled();
      spy.mock.calls.forEach((call) => expect(call[call.length - 1]).toEqual({ readFrom: ReadFrom.Primary }));
    });
  });
});

describe("alert recipient resolver: project-wide recipients without a direct org membership", () => {
  // A sub-org admin: no org row of their own, so a group linked into the org is their only way in.
  const subOrgAdmin = async ({ linked = true, isAccepted = true } = {}) => {
    const w = buildWorld();
    const u1 = await w.member({ isAccepted }, { project: [{ role: ProjectMembershipRole.Admin }], org: false });
    const rootGroup = await w.addGroup([u1], { groupOrgId: randomUUID() });
    if (linked) {
      await w.ac.seed.membership({ scope: AccessScope.Organization, orgId: w.orgId, actor: { groupId: rootGroup } });
    }
    const result = await w.service.resolveMany(
      new Map([
        ["members", [projectMembers(w.projectId)]],
        ["admins", [projectAdmins(w.projectId)]],
        ["approvers", [approvers(w.projectId)]],
        ["named", [user(u1)]]
      ]),
      { orgId: w.orgId, projectId: w.projectId, approvers: { userIds: [u1], groupIds: [] } }
    );
    const emailsIn = (channelId: string) => (result.get(channelId) ?? []).map((recipient) => recipient.email);
    return { u1, emailsIn };
  };

  test("include sub-org members who reach the org through a linked group", async () => {
    const { u1, emailsIn } = await subOrgAdmin();

    expect(emailsIn("members")).toEqual([emailOf(u1)]);
    expect(emailsIn("admins")).toEqual([emailOf(u1)]);
    expect(emailsIn("approvers")).toEqual([emailOf(u1)]);
  });

  test("drop a member who lost their last group path into the org before the cleanup reached them", async () => {
    const { emailsIn } = await subOrgAdmin({ linked: false });

    expect(emailsIn("members")).toEqual([]);
    expect(emailsIn("admins")).toEqual([]);
    expect(emailsIn("approvers")).toEqual([]);
  });

  test("drop a group-only member who hasn't finished signup", async () => {
    const { emailsIn } = await subOrgAdmin({ isAccepted: false });

    expect(emailsIn("members")).toEqual([]);
    expect(emailsIn("admins")).toEqual([]);
    expect(emailsIn("approvers")).toEqual([]);
  });

  test("do not let a user picked by name skip the org check through another channel", async () => {
    const { u1, emailsIn } = await subOrgAdmin();

    expect(emailsIn("named")).toEqual([]);
    expect(emailsIn("members")).toEqual([emailOf(u1)]);
  });
});

describe("filterInScope", () => {
  test("keeps in-scope users and groups and the scope's own project-wide recipients, and drops the rest", async () => {
    const w = buildWorld();
    const inScope = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const outsider = await w.member();
    const ghost = await w.member({ isGhost: true }, { project: [{ role: ProjectMembershipRole.Member }] });
    const projectGroup = await w.addGroup([], { inProject: true });
    const otherGroup = await w.addGroup([]);
    const recipients = [
      user(inScope),
      user(outsider),
      user(ghost),
      group(projectGroup),
      group(otherGroup),
      email("ops@example.com"),
      projectMembers(w.projectId),
      projectAdmins(randomUUID())
    ];
    const scope = { orgId: w.orgId, projectId: w.projectId };

    expect(await w.service.filterInScope(scope, recipients)).toEqual([
      user(inScope),
      group(projectGroup),
      projectMembers(w.projectId)
    ]);
  });

  test("in a project awaiting deletion keeps only the project's own project-wide recipients", async () => {
    const w = buildWorld();
    const inScope = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const projectGroup = await w.addGroup([], { inProject: true });
    w.projects[0].deleteAfter = new Date(Date.now() + 60_000);

    expect(
      await w.service.filterInScope({ orgId: w.orgId, projectId: w.projectId }, [
        user(inScope),
        group(projectGroup),
        projectMembers(w.projectId)
      ])
    ).toEqual([projectMembers(w.projectId)]);
  });

  test("at the org scope keeps only the org's own groups and no project-wide recipients", async () => {
    const w = buildWorld();
    const ownGroup = await w.addGroup([]);
    const foreignGroup = await w.addGroup([], { groupOrgId: randomUUID() });

    expect(
      await w.service.filterInScope({ orgId: w.orgId }, [
        group(ownGroup),
        group(foreignGroup),
        projectMembers(w.projectId)
      ])
    ).toEqual([group(ownGroup)]);
  });
});

describe("pruneOutOfScope", () => {
  test("drops the rows of a user whose org membership was deactivated or never accepted", async () => {
    const w = buildWorld();
    const active = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const deactivated = w.addUser();
    await w.orgMember(deactivated, { isActive: false });
    const invited = w.addUser();
    await w.orgMember(invited, { status: OrgMembershipStatus.Invited });
    const orgChannel = await w.storeChannel([user(active), user(deactivated), user(invited)], { inProject: false });

    await w.inTransaction((tx) => tx.pruneOutOfScope({ userIds: [active, deactivated, invited] }));

    expect(w.stores.state.recipientsOf(orgChannel)).toEqual([user(active)]);
  });

  test("keeps a user reaching the project through a group whose membership is still marked pending", async () => {
    const w = buildWorld();
    const viaGroup = await w.member();
    await w.addGroup([viaGroup], { inProject: true, pending: [viaGroup] });
    const channelId = await w.storeChannel([user(viaGroup)]);

    await w.inTransaction((tx) => tx.pruneOutOfScope({ userIds: [viaGroup] }));

    expect(w.stores.state.recipientsOf(channelId)).toEqual([user(viaGroup)]);
  });

  test("keeps the rows in a project awaiting deletion, since the project can be restored", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const channelId = await w.storeChannel([user(u1)]);
    w.projects[0].deleteAfter = new Date(Date.now() + 60_000);

    await w.inTransaction((tx) => tx.pruneOutOfScope({ userIds: [u1] }));

    expect(w.stores.state.recipientsOf(channelId)).toEqual([user(u1)]);
  });

  test("drops a user's rows in the project they left and keeps their org-level rows", async () => {
    const w = buildWorld();
    const leaver = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const stayer = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const projectChannel = await w.storeChannel([user(leaver), user(stayer)]);
    const orgChannel = await w.storeChannel([user(leaver)], { inProject: false });
    w.removeFromProject("actorUserId", leaver);

    await w.inTransaction((tx) => tx.pruneOutOfScope({ userIds: [leaver, stayer] }));

    expect(w.stores.state.recipientsOf(projectChannel)).toEqual([user(stayer)]);
    expect(w.stores.state.recipientsOf(orgChannel)).toEqual([user(leaver)]);
  });

  test("disables an email channel left with no recipients", async () => {
    const w = buildWorld();
    const leaver = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const channelId = await w.storeChannel([user(leaver)]);
    w.removeFromProject("actorUserId", leaver);

    await w.inTransaction((tx) => tx.pruneOutOfScope({ userIds: [leaver] }));

    expect(w.stores.state.recipientsOf(channelId)).toEqual([]);
    expect(w.stores.state.readChannel(channelId)?.enabled).toBe(false);
  });

  test("checks a group's members with it, since a user row can be backed solely by the group", async () => {
    const w = buildWorld();
    const viaGroup = await w.member();
    const direct = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const g1 = await w.addGroup([viaGroup, direct], { inProject: true });
    const channelId = await w.storeChannel([group(g1), user(viaGroup), user(direct)]);
    w.removeFromProject("actorGroupId", g1);

    await w.inTransaction((tx) => tx.pruneOutOfScope({ groupIds: [g1] }));

    expect(w.stores.state.recipientsOf(channelId)).toEqual([user(direct)]);
  });

  test("keeps the rows of a user who still reaches the project another way, even if listed twice", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    await w.addGroup([u1], { inProject: true });
    const channelId = await w.storeChannel([user(u1)]);
    w.removeFromProject("actorUserId", u1);

    await w.inTransaction((tx) => tx.pruneOutOfScope({ userIds: [u1, u1] }));

    expect(w.stores.state.recipientsOf(channelId)).toEqual([user(u1)]);
  });

  test("does nothing for no principals, and leaves principals still in scope", async () => {
    const w = buildWorld();
    const u1 = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const channelId = await w.storeChannel([user(u1)]);

    await w.inTransaction((tx) => tx.pruneOutOfScope({}));
    await w.inTransaction((tx) => tx.pruneOutOfScope({ userIds: [u1] }));

    expect(w.stores.state.recipientsOf(channelId)).toEqual([user(u1)]);
  });
});

describe("deleteByPrincipals and prepareDeletedGroupCleanup", () => {
  test("deleteByPrincipals drops every row of the principals and disables emptied channels", async () => {
    const w = buildWorld();
    const [u1, u2] = [await w.member(), await w.member()];
    const shared = await w.storeChannel([user(u1), user(u2)]);
    const alone = await w.storeChannel([user(u1)]);

    await w.inTransaction((tx) => tx.deleteByPrincipals({ principalType: AlertPrincipalType.User, principalIds: [] }));
    await w.inTransaction((tx) =>
      tx.deleteByPrincipals({ principalType: AlertPrincipalType.User, principalIds: [u1] })
    );

    expect(w.stores.state.recipientsOf(shared)).toEqual([user(u2)]);
    expect(w.stores.state.readChannel(alone)?.enabled).toBe(false);
  });

  test("deleteByPrincipals drops a deleted group's rows in every org, with no scope check", async () => {
    const w = buildWorld();
    const g1 = await w.addGroup([], { inProject: true });
    const here = await w.storeChannel([group(g1), user(await w.member())]);
    const elsewhere = await w.storeChannel([group(g1), user()], { inProject: false, channelOrgId: randomUUID() });

    await w.inTransaction((tx) =>
      tx.deleteByPrincipals({ principalType: AlertPrincipalType.Group, principalIds: [g1] })
    );

    expect(w.stores.state.recipientsOf(here).map((r) => r.principalType)).toEqual([AlertPrincipalType.User]);
    expect(w.stores.state.recipientsOf(elsewhere).map((r) => r.principalType)).toEqual([AlertPrincipalType.User]);
  });

  test("reads a group's members before the delete, then drops its rows and the members who lost access", async () => {
    const w = buildWorld();
    const viaGroup = await w.member();
    const direct = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const g1 = await w.addGroup([viaGroup, direct], { inProject: true });
    const channelId = await w.storeChannel([group(g1), user(viaGroup), user(direct)]);

    await w.inTransaction(async (tx) => {
      const cleanup = await tx.prepareDeletedGroupCleanup(g1);
      w.deleteGroup(g1);
      await cleanup();
    });

    expect(w.stores.state.recipientsOf(channelId)).toEqual([user(direct)]);
  });
});

describe("findOutOfScopeUserRecipients", () => {
  const sweepAndAdvance = async (w: ReturnType<typeof buildWorld>, input: { limit: number; budgetMs: number }) => {
    const { recipients, advance } = await w.service.findOutOfScopeUserRecipients(input);
    await advance();
    return recipients;
  };

  test("returns each out-of-scope user once per org, up to the limit", async () => {
    const w = buildWorld();
    const stayer = await w.member({}, { project: [{ role: ProjectMembershipRole.Member }] });
    const [left1, left2] = [await w.member(), await w.member()];
    await w.storeChannel([user(stayer), user(left1), user(left2)]);
    await w.storeChannel([user(left1)]);

    const all = await sweepAndAdvance(w, { limit: 10, budgetMs: 60_000 });
    expect(sorted(all.map((row) => row.userId))).toEqual(sorted([left1, left2]));
    expect(all.every((row) => row.orgId === w.orgId)).toBe(true);

    expect(await sweepAndAdvance(w, { limit: 1, budgetMs: 60_000 })).toHaveLength(1);
  });

  test("reads no page once the budget has run out", async () => {
    const w = buildWorld();
    await w.storeChannel([user(await w.member())]);
    const listUserRecipients = vi.spyOn(w.stores.alertChannelStore, "listUserRecipients");

    expect(await sweepAndAdvance(w, { limit: 10, budgetMs: 0 })).toEqual([]);
    expect(listUserRecipients).not.toHaveBeenCalled();
  });

  test("stops paging when the budget runs out between pages", async () => {
    const w = buildWorld();
    const leavers = await Promise.all(Array.from({ length: 501 }, () => w.member()));
    await w.storeChannel(leavers.map((id) => user(id)));
    const listUserRecipients = w.stores.alertChannelStore.listUserRecipients.bind(w.stores.alertChannelStore);
    const pages: number[] = [];
    w.stores.alertChannelStore.listUserRecipients = async (input) => {
      const page = await listUserRecipients(input);
      pages.push(page.length);
      w.advanceClock(1_000);
      return page;
    };

    const found = await sweepAndAdvance(w, { limit: 1_000, budgetMs: 500 });

    expect(pages).toEqual([500]);
    expect(found).toHaveLength(500);
  });

  test("carries on from where the last run's budget ran out, then starts over after the end", async () => {
    const w = buildWorld();
    const stayers = await Promise.all(
      Array.from({ length: 500 }, () => w.member({}, { project: [{ role: ProjectMembershipRole.Member }] }))
    );
    const leaver = await w.member();
    await w.storeChannel([...stayers.map((id) => user(id)), user(leaver)]);
    const listUserRecipients = w.stores.alertChannelStore.listUserRecipients.bind(w.stores.alertChannelStore);
    const pages: { startsAfter?: string; rows: number }[] = [];
    w.stores.alertChannelStore.listUserRecipients = async (input) => {
      const page = await listUserRecipients(input);
      pages.push({ startsAfter: input.after?.userId, rows: page.length });
      w.advanceClock(1_000);
      return page;
    };
    const sweep = () => sweepAndAdvance(w, { limit: 10, budgetMs: 500 });

    const found = [...(await sweep()), ...(await sweep())];
    await sweep();

    expect(found.map((row) => row.userId)).toEqual([leaver]);
    expect(pages.map((page) => page.rows)).toEqual([500, 1, 500]);
    expect(pages[0].startsAfter).toBeUndefined();
    expect(pages[1].startsAfter).toBeDefined();
    expect(pages[2].startsAfter).toBeUndefined();
  });

  test("starts the next run after the row that reached the limit", async () => {
    const w = buildWorld();
    const leavers = await Promise.all(Array.from({ length: 3 }, () => w.member()));
    await w.storeChannel(leavers.map((id) => user(id)));

    const first = await sweepAndAdvance(w, { limit: 2, budgetMs: 60_000 });
    const second = await sweepAndAdvance(w, { limit: 2, budgetMs: 60_000 });

    expect(first).toHaveLength(2);
    expect(sorted([...first, ...second].map((row) => row.userId))).toEqual(sorted(leavers));
    expect(await w.stores.alertRecipientSweepCursorCache.load()).toBeUndefined();
  });

  test("starts the next run over when the limit is reached on the last row", async () => {
    const w = buildWorld();
    const leavers = await Promise.all(Array.from({ length: 2 }, () => w.member()));
    await w.storeChannel(leavers.map((id) => user(id)));

    const found = await sweepAndAdvance(w, { limit: 2, budgetMs: 60_000 });

    expect(sorted(found.map((row) => row.userId))).toEqual(sorted(leavers));
    expect(await w.stores.alertRecipientSweepCursorCache.load()).toBeUndefined();
  });

  test("finds the same recipients again until the caller advances", async () => {
    const w = buildWorld();
    const leavers = await Promise.all(Array.from({ length: 3 }, () => w.member()));
    await w.storeChannel(leavers.map((id) => user(id)));

    const first = await w.service.findOutOfScopeUserRecipients({ limit: 2, budgetMs: 60_000 });
    const retried = await w.service.findOutOfScopeUserRecipients({ limit: 2, budgetMs: 60_000 });

    expect(retried.recipients).toEqual(first.recipients);
    expect(await w.stores.alertRecipientSweepCursorCache.load()).toBeUndefined();
  });
});
