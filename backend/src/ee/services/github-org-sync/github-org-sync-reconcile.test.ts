import { Knex } from "knex";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { AccessScope } from "@app/db/schemas";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { AuditLogInfo } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { GROUP_MEMBERSHIP_REMOVED_EVENT } from "@app/services/org/org-membership-events";

import { githubOrgSyncServiceFactory } from "./github-org-sync-service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const { clearPersonalValuesInProjects } = vi.hoisted(() => ({ clearPersonalValuesInProjects: vi.fn() }));
vi.mock("@app/ee/services/agent-vault-personal-value/agent-vault-personal-value-fns", () => ({
  clearPersonalValuesInProjects
}));

const github = vi.hoisted(() => ({ userTeams: [] as string[], orgTeams: [] as { name: string; logins: string[] }[] }));

const githubClient = {
  assertStoredTokenUsable: vi.fn().mockResolvedValue(undefined),
  listUserTeams: async () => ({
    login: "gh-user",
    teams: github.userTeams.map((name) => ({ name, description: "" }))
  }),
  listTeams: async () =>
    github.orgTeams.map(({ name, logins }) => ({
      slug: name,
      name,
      description: null,
      members: logins.map((login) => ({ login, databaseId: Number(login.slice(1)) }))
    }))
};

const ORG_ID = "org-1";
const SUB_ORG_ID = "sub-org-1";
const TX = { sentinel: "tx", executionPromise: Promise.resolve() } as unknown as Knex;
const auditLogInfo = {} as AuditLogInfo;

const createService = () => {
  const emit = vi.fn().mockResolvedValue(undefined);
  const addUsers = vi.fn().mockResolvedValue([]);
  const userGroupMembershipService = {
    within: vi.fn(() => ({ addUsers })),
    resolveRootOrgId: vi.fn().mockResolvedValue(ORG_ID)
  };
  const groupDAL = {
    transaction: vi.fn(async (cb: (tx: Knex) => Promise<unknown>) => cb(TX)),
    find: vi.fn(),
    insertMany: vi.fn(async (rows: { name: string; slug: string }[]) =>
      rows.map((row) => ({ ...row, id: `new-${row.name}` }))
    ),
    findGroupOrgIds: vi.fn(async () => [ORG_ID, SUB_ORG_ID])
  };
  const orgMembershipDAL = { findOrgMembershipsWithUsersByOrgId: vi.fn() };
  const userAliasDAL = { find: vi.fn() };
  const userGroupMembershipDAL = {
    find: vi.fn(),
    findGroupMembershipsByUserIdInOrg: vi.fn(),
    findGroupMembershipsByGroupIdInOrg: vi.fn(),
    delete: vi.fn().mockResolvedValue([])
  };
  const membershipGroupDAL = {
    insertMany: vi.fn(async (rows: unknown[]) => rows.map((row, index) => ({ ...(row as object), id: `m-${index}` }))),
    find: vi.fn().mockResolvedValue([{ scopeProjectId: "p-1" }, { scopeProjectId: "p-2" }, { scopeProjectId: "p-1" }])
  };
  const identityGroupMembershipDAL = { find: vi.fn() };
  const agentVaultPersonalValueDAL = { deleteForActorsWithoutGrant: vi.fn(), findProjectIdsWithValues: vi.fn() };
  const licenseService = new FakeLicenseService().setPlan(ORG_ID, { githubOrgSync: true });

  const service = githubOrgSyncServiceFactory({
    githubClient: githubClient as never,
    githubOrgSyncDAL: {
      findOne: vi.fn().mockResolvedValue({ isActive: true, githubOrgName: "acme", encryptedGithubOrgAccessToken: "x" })
    } as never,
    orgPermissionService: {
      getOrgPermission: vi
        .fn()
        .mockResolvedValue(Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }))
    } as never,
    kmsDataKeyService: {
      createCipherPairWithDataKey: vi.fn().mockResolvedValue({ decryptor: () => Buffer.from("token") })
    } as never,
    userGroupMembershipDAL: userGroupMembershipDAL as never,
    groupDAL: groupDAL as never,
    membershipRoleDAL: { insertMany: vi.fn().mockResolvedValue([]) } as never,
    membershipGroupDAL: membershipGroupDAL as never,
    identityGroupMembershipDAL: identityGroupMembershipDAL as never,
    agentVaultPersonalValueDAL: agentVaultPersonalValueDAL as never,
    licenseService,
    usageMeteringService: new FakeUsageMeteringService(),
    orgMembershipDAL: orgMembershipDAL as never,
    userAliasDAL: userAliasDAL as never,
    alertChannelRecipientDAL: { pruneOutOfScopeRecipients: vi.fn().mockResolvedValue(undefined) } as never,
    auditLogService: { createAuditLog: vi.fn().mockResolvedValue(undefined) } as never,
    pamPermissionService: {} as never,
    pamAccountDAL: {} as never,
    pamSessionDAL: { find: vi.fn().mockResolvedValue([]), update: vi.fn() } as never,
    userDAL: {} as never,
    gatewayV2Service: {} as never,
    eventEmitter: { emit },
    userGroupMembershipService: userGroupMembershipService as never
  });

  return {
    service,
    groupDAL,
    userGroupMembershipDAL,
    orgMembershipDAL,
    userAliasDAL,
    membershipGroupDAL,
    identityGroupMembershipDAL,
    agentVaultPersonalValueDAL,
    userGroupMembershipService,
    addUsers,
    emit
  };
};

// The clear needs the group rows gone first, in the same transaction, so it sees who still reaches each bundle.
const expectPersonalValuesClearedAfterDelete = (
  {
    userGroupMembershipDAL,
    membershipGroupDAL,
    identityGroupMembershipDAL,
    agentVaultPersonalValueDAL
  }: Pick<
    ReturnType<typeof createService>,
    "userGroupMembershipDAL" | "membershipGroupDAL" | "identityGroupMembershipDAL" | "agentVaultPersonalValueDAL"
  >,
  { groupIds, userIds }: { groupIds: string[]; userIds: string[] }
) => {
  expect(membershipGroupDAL.find).toHaveBeenCalledWith(
    { scope: AccessScope.Project, $in: { actorGroupId: groupIds } },
    { tx: TX }
  );
  expect(clearPersonalValuesInProjects).toHaveBeenCalledTimes(1);
  expect(clearPersonalValuesInProjects).toHaveBeenCalledWith(
    { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
    { projectIds: ["p-1", "p-2"], userIds },
    TX
  );
  expect(clearPersonalValuesInProjects.mock.invocationCallOrder[0]).toBeGreaterThan(
    userGroupMembershipDAL.delete.mock.invocationCallOrder[0]
  );
};

describe("GitHub org sync and org access reconcile", () => {
  beforeEach(() => vi.clearAllMocks());

  test("login sync emits a group membership removal per group the user left, and adds through User Accounts", async () => {
    const deps = createService();
    const { service, groupDAL, userGroupMembershipDAL, userGroupMembershipService, addUsers, emit } = deps;
    github.userTeams = ["kept", "existing", "brand-new"];
    userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg.mockResolvedValue([
      { groupId: "g-kept", groupName: "kept" },
      { groupId: "g-left", groupName: "left" }
    ]);
    groupDAL.find.mockResolvedValue([{ id: "g-existing", name: "existing", slug: "existing" }]);

    await service.syncUserGroups({
      orgId: ORG_ID,
      userId: "user-1",
      username: "user-1@example.com",
      accessToken: "token",
      auditLogInfo
    });

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      [
        {
          id: expect.any(String) as string,
          type: GROUP_MEMBERSHIP_REMOVED_EVENT,
          data: {
            groupId: "g-left",
            orgIds: [ORG_ID, SUB_ORG_ID],
            members: [{ actorType: ActorType.USER, actorId: "user-1" }]
          }
        }
      ],
      TX
    );
    expect(groupDAL.findGroupOrgIds).toHaveBeenCalledWith("g-left", TX);
    expectPersonalValuesClearedAfterDelete(deps, { groupIds: ["g-left"], userIds: ["user-1"] });

    expect(userGroupMembershipService.resolveRootOrgId).toHaveBeenCalledWith(ORG_ID);
    expect(addUsers.mock.calls).toEqual([
      [
        {
          group: { id: "new-brand-new", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "brand-new" },
          userIds: ["user-1"],
          strict: false
        }
      ],
      [
        {
          group: { id: "g-existing", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "existing" },
          userIds: ["user-1"],
          strict: false
        }
      ]
    ]);
  });

  test("manual sync emits the removed members of each team, and adds the joined ones through User Accounts", async () => {
    const deps = createService();
    const { service, groupDAL, userGroupMembershipDAL, orgMembershipDAL, userAliasDAL, addUsers, emit } = deps;
    // GitHub ids match the user ids' digits: u1 stays, u2 left the team, u3 joined it.
    github.orgTeams = [{ name: "team", logins: ["u1", "u3"] }];
    orgMembershipDAL.findOrgMembershipsWithUsersByOrgId.mockResolvedValue(
      ["1", "2", "3"].map((n) => ({
        id: `om-${n}`,
        status: "accepted",
        isActive: true,
        user: { id: `user-${n}`, username: `user-${n}@example.com`, email: `user-${n}@example.com` }
      }))
    );
    userAliasDAL.find.mockResolvedValue(
      ["1", "2", "3"].map((n) => ({ externalId: n, userId: `user-${n}`, isEmailVerified: true }))
    );
    groupDAL.find.mockResolvedValue([{ id: "g-team", name: "team", slug: "team" }]);
    userGroupMembershipDAL.find.mockResolvedValue([
      { groupId: "g-team", userId: "user-1" },
      { groupId: "g-team", userId: "user-2" }
    ]);
    userGroupMembershipDAL.findGroupMembershipsByGroupIdInOrg.mockResolvedValue([
      { id: "ugm-1", groupId: "g-team", groupName: "team", orgMembershipId: "om-1" },
      { id: "ugm-2", groupId: "g-team", groupName: "team", orgMembershipId: "om-2" }
    ]);

    await service.syncAllTeams({
      orgPermission: { principal: { type: ActorType.USER, id: "actor-1", authMethod: null }, org: { id: ORG_ID } },
      auditLogInfo
    } as never);

    expect(userGroupMembershipDAL.delete).toHaveBeenCalledWith({ $in: { id: ["ugm-2"] } }, TX);
    expectPersonalValuesClearedAfterDelete(deps, { groupIds: ["g-team"], userIds: ["user-2"] });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      [
        {
          id: expect.any(String) as string,
          type: GROUP_MEMBERSHIP_REMOVED_EVENT,
          data: {
            groupId: "g-team",
            orgIds: [ORG_ID, SUB_ORG_ID],
            members: [{ actorType: ActorType.USER, actorId: "user-2" }]
          }
        }
      ],
      TX
    );

    expect(addUsers).toHaveBeenCalledTimes(1);
    expect(addUsers).toHaveBeenCalledWith({
      group: { id: "g-team", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "team" },
      userIds: ["user-3"],
      strict: false
    });
  });
});
