import { Knex } from "knex";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { AuditLogInfo } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";

import { githubOrgSyncServiceFactory } from "./github-org-sync-service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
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
const TX = { sentinel: "tx", executionPromise: Promise.resolve() } as unknown as Knex;
const auditLogInfo = {} as AuditLogInfo;

const createService = () => {
  const addUsers = vi.fn().mockResolvedValue([]);
  const removeUsers = vi.fn().mockResolvedValue([]);
  const userGroupMembershipService = {
    within: vi.fn(() => ({ addUsers, removeUsers })),
    resolveRootOrgId: vi.fn().mockResolvedValue(ORG_ID)
  };
  const groupDAL = {
    transaction: vi.fn(async (cb: (tx: Knex) => Promise<unknown>) => cb(TX)),
    find: vi.fn(),
    insertMany: vi.fn(async (rows: { name: string; slug: string }[]) =>
      rows.map((row) => ({ ...row, id: `new-${row.name}` }))
    )
  };
  const orgMembershipDAL = { findOrgMembershipsWithUsersByOrgId: vi.fn() };
  const userAliasDAL = { find: vi.fn() };
  const userGroupMembershipDAL = {
    find: vi.fn(),
    findGroupMembershipsByUserIdInOrg: vi.fn(),
    findGroupMembershipsByGroupIdInOrg: vi.fn()
  };
  const membershipGroupDAL = {
    insertMany: vi.fn(async (rows: unknown[]) => rows.map((row, index) => ({ ...(row as object), id: `m-${index}` })))
  };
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
    licenseService,
    usageMeteringService: new FakeUsageMeteringService(),
    orgMembershipDAL: orgMembershipDAL as never,
    userAliasDAL: userAliasDAL as never,
    auditLogService: { createAuditLog: vi.fn().mockResolvedValue(undefined) } as never,
    userGroupMembershipService: userGroupMembershipService as never
  });

  return {
    service,
    groupDAL,
    userGroupMembershipDAL,
    orgMembershipDAL,
    userAliasDAL,
    userGroupMembershipService,
    addUsers,
    removeUsers
  };
};

describe("GitHub org sync membership changes", () => {
  beforeEach(() => vi.clearAllMocks());

  test("login sync removes the user from each group they left and adds them to the rest through User Accounts", async () => {
    const { service, groupDAL, userGroupMembershipDAL, userGroupMembershipService, addUsers, removeUsers } =
      createService();
    github.userTeams = ["kept", "existing", "brand-new"];
    userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg.mockResolvedValue([
      { groupId: "g-kept", groupName: "kept", groupSlug: "kept" },
      { groupId: "g-left", groupName: "left", groupSlug: "left" }
    ]);
    groupDAL.find.mockResolvedValue([{ id: "g-existing", name: "existing", slug: "existing" }]);

    await service.syncUserGroups({
      orgId: ORG_ID,
      userId: "user-1",
      username: "user-1@example.com",
      accessToken: "token",
      auditLogInfo
    });

    expect(userGroupMembershipService.resolveRootOrgId).toHaveBeenCalledWith(ORG_ID);
    expect(removeUsers.mock.calls).toEqual([
      [
        {
          group: { id: "g-left", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "left" },
          userIds: ["user-1"],
          strict: false
        }
      ]
    ]);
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

  test("manual sync removes the members who left each team and adds the ones who joined through User Accounts", async () => {
    const { service, groupDAL, userGroupMembershipDAL, orgMembershipDAL, userAliasDAL, addUsers, removeUsers } =
      createService();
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

    expect(removeUsers.mock.calls).toEqual([
      [{ group: { id: "g-team", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "team" }, userIds: ["user-2"], strict: false }]
    ]);
    expect(addUsers.mock.calls).toEqual([
      [{ group: { id: "g-team", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "team" }, userIds: ["user-3"], strict: false }]
    ]);
  });
});
