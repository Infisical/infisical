import { ReadFrom } from "@app/domains/lib/data-access";
import { Group, Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { TUserGroupMembershipChange } from "../dependencies";
import { GithubOrgSyncService } from "./service";
import { githubOrgSyncChangesOf } from "./sync-changes";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const github = vi.hoisted(() => ({ userTeams: [] as string[], orgTeams: [] as { name: string; logins: string[] }[] }));

const githubClient = {
  assertOrganizationReadable: vi.fn().mockResolvedValue(undefined),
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

const createService = () => {
  const addUsers = vi.fn().mockResolvedValue([]);
  const removeUsers = vi.fn().mockResolvedValue([]);
  const userGroupMemberships = {
    addUsers,
    removeUsers,
    // Each change goes through addUsers or removeUsers, so a test reads every change from those two.
    applyUserGroupChanges: vi.fn(async (changes: TUserGroupMembershipChange[]) => {
      for (const { action, ...change } of changes) {
        // eslint-disable-next-line no-await-in-loop
        await (action === "add" ? addUsers(change) : removeUsers(change));
      }
    }),
    resolveRootOrgId: vi.fn().mockResolvedValue(ORG_ID)
  };
  const groupManagementService = {
    listOrgGroups: vi.fn(),
    createGroup: vi.fn(async ({ name, slug, orgId }: { name: string; slug: string; orgId: string }) => ({
      id: `new-${name}`,
      name,
      slug,
      orgId
    }))
  };
  const groupService = { findUserGroupsInOrg: vi.fn() };
  const groupMemberService = { findMembers: vi.fn() };
  const membershipService = { listMembers: vi.fn() };
  const federatedAccountService = { listLinkedAccounts: vi.fn() };
  const licenseService = new FakeLicenseService().setPlan(ORG_ID, { githubOrgSync: true });

  const service = new GithubOrgSyncService(
    {
      findByOrgId: vi.fn().mockResolvedValue({
        isSyncEnabled: true,
        githubOrgName: "acme",
        orgId: ORG_ID,
        encryptedAccessToken: Buffer.from("x")
      })
    } as never,
    {
      getOrgPermission: vi
        .fn()
        .mockResolvedValue(Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] }))
    } as never,
    licenseService,
    { createCipherPairWithDataKey: vi.fn().mockResolvedValue({ decryptor: () => Buffer.from("token") }) } as never,
    githubClient,
    groupManagementService as never,
    groupService as never,
    groupMemberService as never,
    membershipService as never,
    federatedAccountService as never,
    userGroupMemberships as never
  );

  return {
    service,
    groupManagementService,
    groupService,
    groupMemberService,
    membershipService,
    federatedAccountService,
    userGroupMemberships,
    addUsers,
    removeUsers
  };
};

const group = (id: string, name: string) =>
  Group.restore({ id, name, slug: name, orgId: ORG_ID, createdAt: new Date(0), updatedAt: new Date(0) });
const orgGroup = (id: string, name: string) => ({ group: group(id, name), role: "member", roleId: null });

const actor = {
  principal: { type: ActorType.USER, id: "actor-1", authMethod: null },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as never;

// GitHub ids match the user ids' digits: u1 stays, u2 left the team, u3 joined it.
const arrangeTeamWithMembers = (setup: ReturnType<typeof createService>) => {
  github.orgTeams = [{ name: "team", logins: ["u1", "u3"] }];
  setup.membershipService.listMembers.mockResolvedValue(
    ["1", "2", "3"].map((n) => ({ status: "accepted", isActive: true, actor: { id: `user-${n}` } }))
  );
  setup.federatedAccountService.listLinkedAccounts.mockResolvedValue(
    ["1", "2", "3"].map((n) => ({
      user: { id: `user-${n}`, username: `user-${n}@example.com`, email: `user-${n}@example.com` },
      externalIds: [n]
    }))
  );
  setup.groupManagementService.listOrgGroups.mockResolvedValue([orgGroup("g-team", "team")]);
  setup.groupMemberService.findMembers.mockResolvedValue([{ actor: { id: "user-1" } }, { actor: { id: "user-2" } }]);
};

describe("GitHub org sync membership changes", () => {
  beforeEach(() => vi.clearAllMocks());

  test("login sync removes the user from each group they left and adds them to the rest through User Accounts", async () => {
    const { service, groupManagementService, groupService, userGroupMemberships, addUsers, removeUsers } =
      createService();
    github.userTeams = ["kept", "existing", "brand-new"];
    groupService.findUserGroupsInOrg.mockResolvedValue([group("g-kept", "kept"), group("g-left", "left")]);
    groupManagementService.listOrgGroups.mockResolvedValue([
      orgGroup("g-kept", "kept"),
      orgGroup("g-existing", "existing"),
      orgGroup("g-left", "left")
    ]);

    const report = await service.syncUserGroups({
      orgId: ORG_ID,
      userId: "user-1",
      username: "user-1@example.com",
      accessToken: "token"
    });

    expect(userGroupMemberships.resolveRootOrgId).toHaveBeenCalledWith(ORG_ID);
    expect(userGroupMemberships.applyUserGroupChanges).toHaveBeenCalledTimes(3);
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
    expect(groupService.findUserGroupsInOrg).toHaveBeenCalledWith(
      { orgId: ORG_ID, userId: "user-1" },
      { readFrom: ReadFrom.Primary }
    );
    expect(groupManagementService.listOrgGroups).toHaveBeenCalledWith(ORG_ID, { readFrom: ReadFrom.Primary });
    expect(report?.changes.map(({ action, groupName }) => [action, groupName])).toEqual([
      ["add", "brand-new"],
      ["add", "existing"],
      ["remove", "left"]
    ]);
  });

  test("manual sync removes the members who left each team and adds the ones who joined through User Accounts", async () => {
    const setup = createService();
    arrangeTeamWithMembers(setup);

    const result = await setup.service.syncAllTeams(actor);

    expect(setup.removeUsers.mock.calls).toEqual([
      [{ group: { id: "g-team", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "team" }, userIds: ["user-2"], strict: false }]
    ]);
    expect(setup.addUsers.mock.calls).toEqual([
      [{ group: { id: "g-team", orgId: ORG_ID, rootOrgId: ORG_ID, slug: "team" }, userIds: ["user-3"], strict: false }]
    ]);
    expect(setup.membershipService.listMembers).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      readFrom: ReadFrom.Primary
    });
    expect(setup.federatedAccountService.listLinkedAccounts).toHaveBeenCalledWith(expect.anything(), {
      readFrom: ReadFrom.Primary
    });
    expect(setup.groupManagementService.listOrgGroups).toHaveBeenCalledWith(ORG_ID, { readFrom: ReadFrom.Primary });
    expect(setup.groupMemberService.findMembers).toHaveBeenCalledTimes(3);
    [1, 2, 3].forEach((n) =>
      expect(setup.groupMemberService.findMembers).toHaveBeenNthCalledWith(n, expect.anything(), {
        readFrom: ReadFrom.Primary
      })
    );
    expect(result).toMatchObject({
      totalUsers: 3,
      errors: [],
      createdTeams: [],
      updatedTeams: ["team"],
      removedMemberships: 1,
      githubOrgName: "acme"
    });
  });

  test("a manual sync that fails after a change carries the change on the error", async () => {
    const setup = createService();
    arrangeTeamWithMembers(setup);
    const failure = new Error("removal failed");
    setup.removeUsers.mockRejectedValue(failure);

    const result = setup.service.syncAllTeams(actor);

    await expect(result).rejects.toBe(failure);
    expect(githubOrgSyncChangesOf(failure)?.changes).toEqual([
      { action: "add", groupId: "g-team", groupName: "team", userId: "user-3", username: "user-3@example.com" }
    ]);
  });
});
