import { describe, expect, test, vi } from "vitest";

import { AccessScope, ProjectMembershipRole, ResourceType } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { ActorPermission, Permission, TPermissionRule } from "@app/domains/platform/access-control/ce/module";
import {
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionGroupActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub,
  ProjectPermissionSet
} from "@app/domains/platform/projects/ce/module";
import { AgentVaultMemberType } from "@app/ee/services/agent-vault/agent-vault-enums";
import { ActorType } from "@app/lib/auth/actor-types";
import { lockMembershipsById } from "@app/services/membership/membership-dal";

import { agentVaultMembershipServiceFactory } from "./agent-vault-membership-service";

// The real lock queries the database. Here only when the removal takes it matters.
vi.mock("@app/services/membership/membership-dal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/services/membership/membership-dal")>()),
  lockMembershipsById: vi.fn(async () => [])
}));

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";
const OTHER_PROJECT_ID = "project-2";
const ACTOR_ID = "actor-1";
const IDENTITY_ID = "identity-1";
const GROUP_ID = "group-1";
const OTHER_USER_ID = "user-2";
const THIRD_USER_ID = "user-3";
const INSERTED_AT = new Date("2026-01-01T00:00:00Z");

const addIds = { userIds: [], groupIds: [], machineIdentityIds: [IDENTITY_ID], emails: [] };

const ctx = {
  principal: { type: ActorType.USER, id: ACTOR_ID },
  org: { id: ORG_ID }
} as unknown as Parameters<ReturnType<typeof agentVaultMembershipServiceFactory>["addProductMembers"]>[0]["ctx"];

const ctxWith = (shouldUseNewPrivilegeSystem: boolean) =>
  ({ ...ctx, org: { ...ctx.org, shouldUseNewPrivilegeSystem } }) as typeof ctx;

const buildTx = (adminCount: number) => {
  const chain: Record<string, unknown> = {};
  ["join", "where", "orWhere", "whereNotIn", "whereIn", "countDistinct"].forEach((method) => {
    chain[method] = vi.fn((arg: unknown) => {
      if (typeof arg === "function") (arg as (qb: unknown) => void)(chain);
      return chain;
    });
  });
  chain.first = vi
    .fn()
    .mockResolvedValueOnce({ count: String(adminCount) })
    .mockResolvedValue({ count: "1" });

  const tx = vi.fn(() => chain) as unknown as { raw: ReturnType<typeof vi.fn>; chain: typeof chain };
  tx.raw = vi.fn();
  tx.chain = chain;
  return tx;
};

// Only the collaborators these three guards touch; everything else is left undefined so a guard that
// fails to short-circuit shows up as a crash rather than a silent pass. findActorsWithActiveOrgAccess
// follows the org read, and groupReachableIds fakes actors that reach the org only through a group.
type TTestRule = { action: string | string[]; subject: string; conditions?: unknown };

// Agent Vault's real role rules are EE-only, so these stub just what the guards read: admin manages members,
// groups and identities; member only runs sessions.
const agentVaultMemberRules: TTestRule[] = [
  {
    action: [
      ProjectPermissionAgentVaultSessionActions.Read,
      ProjectPermissionAgentVaultSessionActions.Create,
      ProjectPermissionAgentVaultSessionActions.Edit,
      ProjectPermissionAgentVaultSessionActions.Revoke
    ],
    subject: ProjectPermissionSub.AgentVaultSessions
  }
];
const agentVaultAdminRules: TTestRule[] = [
  ...agentVaultMemberRules,
  {
    action: [
      ProjectPermissionMemberActions.Create,
      ProjectPermissionMemberActions.Edit,
      ProjectPermissionMemberActions.Delete,
      ProjectPermissionMemberActions.Read,
      ProjectPermissionMemberActions.GrantPrivileges,
      ProjectPermissionMemberActions.AssignRole,
      ProjectPermissionMemberActions.AssignAdditionalPrivileges,
      ProjectPermissionMemberActions.AssumePrivileges
    ],
    subject: ProjectPermissionSub.Member
  },
  {
    action: [
      ProjectPermissionGroupActions.Create,
      ProjectPermissionGroupActions.Edit,
      ProjectPermissionGroupActions.Delete,
      ProjectPermissionGroupActions.Read,
      ProjectPermissionGroupActions.GrantPrivileges,
      ProjectPermissionGroupActions.AssignRole
    ],
    subject: ProjectPermissionSub.Groups
  },
  {
    action: [
      ProjectPermissionIdentityActions.Create,
      ProjectPermissionIdentityActions.Edit,
      ProjectPermissionIdentityActions.Delete,
      ProjectPermissionIdentityActions.Read,
      ProjectPermissionIdentityActions.GrantPrivileges,
      ProjectPermissionIdentityActions.AssignRole,
      ProjectPermissionIdentityActions.AssignAdditionalPrivileges,
      ProjectPermissionIdentityActions.AssumePrivileges
    ],
    subject: ProjectPermissionSub.Identity
  }
];

const buildService = ({
  identityProjectId = null as string | null,
  productMemberships = [] as ({ id: string } & Record<string, string | null>)[],
  adminMembershipIds = [] as string[],
  groupReachableIds = [] as string[],
  // A role of its own, in place of Agent Vault admin.
  rules = agentVaultAdminRules,
  // Off is the legacy system, where the boundary compares rule sets instead of checking assign-role.
  shouldUseNewPrivilegeSystem = false
} = {}) => {
  const txs: ReturnType<typeof buildTx>[] = [];
  const deps = {
    projectPermissionService: {
      getProjectPermissionByRoles: vi.fn(async ({ roles }: { roles: string[] }) =>
        roles.map((role) => ({
          permission: Permission.fromRules({
            rules: (role === ProjectMembershipRole.Admin
              ? agentVaultAdminRules
              : agentVaultMemberRules) as unknown as TPermissionRule<ProjectPermissionSet>[]
          }),
          role: { name: role, slug: role }
        }))
      ),
      getProjectPermission: vi.fn().mockResolvedValue(
        ActorPermission.of({
          rules: rules as unknown as TPermissionRule<ProjectPermissionSet>[],
          usesNewPrivilegeSystem: shouldUseNewPrivilegeSystem
        })
      )
    },
    machineIdentityService: {
      findByIds: vi
        .fn()
        .mockResolvedValue([{ id: IDENTITY_ID, name: "agent", orgId: ORG_ID, projectId: identityProjectId }])
    },
    groupDAL: { find: vi.fn().mockResolvedValue([]) },
    userDAL: { find: vi.fn().mockResolvedValue([]) },
    federatedAccountService: {
      queryOrgMemberAccounts: vi.fn().mockResolvedValue({ resolved: new Map(), ambiguousIdentifiers: [] })
    },
    orgDAL: {
      findById: vi.fn().mockResolvedValue({ id: ORG_ID, rootOrgId: null, shouldUseNewPrivilegeSystem }),
      lockActorsForOrgAccess: vi.fn().mockResolvedValue(undefined),
      findActorsWithActiveOrgAccess: vi.fn(
        async ({ userIds, identityIds }: { userIds: string[]; identityIds: string[] }) => {
          const active = async (column: "actorUserId" | "actorIdentityId", ids: string[]) => {
            if (!ids.length) return new Set<string>();
            const rows = (await deps.membershipDAL.find({
              scope: AccessScope.Organization,
              $in: { [column]: ids }
            })) as Record<string, unknown>[];
            const direct = rows.filter((row) => ids.includes(row[column] as string));
            const withRow = new Set(direct.map((row) => row[column] as string));
            return new Set([
              ...direct.filter((row) => row.isActive).map((row) => row[column] as string),
              ...ids.filter((id) => groupReachableIds.includes(id) && !withRow.has(id))
            ]);
          };
          return {
            userIds: await active("actorUserId", userIds),
            identityIds: await active("actorIdentityId", identityIds)
          };
        }
      )
    },
    membershipDAL: {
      // The organization read is how an actor is judged to exist here, so it answers for whatever it is
      // asked about. That is what an org holds for every actor it reaches, including one it does not own
      // itself and one another product scoped to its own project.
      find: vi.fn(({ scope, $in }: { scope: string; $in?: Record<string, string[] | undefined> }) =>
        Promise.resolve(
          scope === AccessScope.Project
            ? productMemberships.map((row) => ({ actorIdentityId: IDENTITY_ID, createdAt: INSERTED_AT, ...row }))
            : Object.entries($in ?? {}).flatMap(([column, ids]) =>
                (ids ?? []).map((id) => ({ id: `org-${id}`, [column]: id, isActive: true }))
              )
        )
      ),
      // assertWillRetainProjectAdmin takes an advisory lock through tx.raw, then counts live admins
      // with a query built off tx() itself. The chain answers with the fixture's admin count, so
      // adminMembershipIds still decides whether the guard lets the write through.
      transaction: vi.fn((cb: (tx: unknown) => unknown) => {
        const tx = buildTx(adminMembershipIds.length);
        txs.push(tx);
        return Promise.resolve(cb(tx));
      }),
      insertMany: vi.fn((rows: Record<string, unknown>[]) =>
        Promise.resolve(rows.map((row) => ({ ...row, id: "mem-new", createdAt: INSERTED_AT })))
      ),
      delete: vi.fn().mockResolvedValue([])
    },
    membershipRoleDAL: {
      find: vi
        .fn()
        .mockResolvedValue(adminMembershipIds.map((id) => ({ membershipId: id, role: ProjectMembershipRole.Admin }))),
      insertMany: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined)
    },
    projectAccessRequestDAL: { delete: vi.fn().mockResolvedValue(undefined) },
    agentVaultPersonalValueDAL: { deleteForActorsWithoutGrant: vi.fn().mockResolvedValue(0) },
    agentVaultMemberDAL: { findAvailableActors: vi.fn().mockResolvedValue({ members: [], totalCount: 0 }) },
    agentVaultGitHubService: {
      revokeForGrants: vi.fn().mockResolvedValue(["github-session"]),
      revokeSessionCredentials: vi.fn().mockResolvedValue(undefined)
    },
    userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) },
    identityGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) }
  };

  const service = agentVaultMembershipServiceFactory(
    deps as unknown as Parameters<typeof agentVaultMembershipServiceFactory>[0]
  );
  return { service, deps, txs };
};

describe("agentVaultMembership guards", () => {
  // A project-scoped identity also carries an org-scope NoAccess membership, so the organization check
  // alone lets another product's identity in, and it could then mint Agent Vault sessions.
  test("refuses an identity scoped to another project", async () => {
    const { service, deps } = buildService({ identityProjectId: OTHER_PROJECT_ID });

    await expect(
      service.addProductMembers({
        projectId: PROJECT_ID,
        ...addIds,
        role: ProjectMembershipRole.Member,
        ctx
      })
    ).rejects.toThrow("belong to another project");

    expect(deps.membershipDAL.insertMany).not.toHaveBeenCalled();
  });

  test("accepts an identity that belongs to no project", async () => {
    const { service } = buildService({ identityProjectId: null });

    const { members } = await service.addProductMembers({
      projectId: PROJECT_ID,
      ...addIds,
      role: ProjectMembershipRole.Member,
      ctx
    });

    expect(members[0]).toMatchObject({
      type: AgentVaultMemberType.MachineIdentity,
      id: IDENTITY_ID,
      addedAt: INSERTED_AT
    });
  });

  test("accepts an identity created inside Agent Vault itself", async () => {
    const { service } = buildService({ identityProjectId: PROJECT_ID });

    const { members } = await service.addProductMembers({
      projectId: PROJECT_ID,
      ...addIds,
      role: ProjectMembershipRole.Member,
      ctx
    });

    expect(members[0]).toMatchObject({
      type: AgentVaultMemberType.MachineIdentity,
      id: IDENTITY_ID,
      addedAt: INSERTED_AT
    });
  });

  // Removing only the membership would leave the identity live but off every screen: this product's tab
  // lists by membership, and the organization list hides project-scoped identities.
  test("refuses to detach an identity Agent Vault owns, pointing at delete instead", async () => {
    const { service, deps } = buildService({ identityProjectId: PROJECT_ID });

    await expect(service.revokeProductMembers({ projectId: PROJECT_ID, ...addIds, ctx })).rejects.toThrow(
      "Delete the identity instead"
    );

    expect(deps.membershipDAL.delete).not.toHaveBeenCalled();
  });

  test("still detaches an identity the organization owns", async () => {
    const { service, deps } = buildService({
      identityProjectId: null,
      productMemberships: [{ id: "mem-1" }],
      adminMembershipIds: ["mem-other"]
    });

    vi.mocked(lockMembershipsById).mockClear();
    await service.revokeProductMembers({ projectId: PROJECT_ID, ...addIds, ctx });

    expect(deps.membershipDAL.delete).toHaveBeenCalledWith({ $in: { id: ["mem-1"] } }, expect.anything());
    // Locked in id order before anything is deleted, the order a delegation save takes them in.
    expect(lockMembershipsById).toHaveBeenCalledWith(["mem-1"], expect.anything());
    expect(vi.mocked(lockMembershipsById).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deps.membershipDAL.delete).mock.invocationCallOrder[0]
    );
    // Leaving Agent Vault loses every bundle, so the cleanup covers the whole project for this identity.
    expect(deps.agentVaultPersonalValueDAL.deleteForActorsWithoutGrant).toHaveBeenCalledWith(
      { projectId: PROJECT_ID, accessBundleId: undefined, userIds: [], identityIds: [IDENTITY_ID] },
      expect.anything()
    );
  });

  test.each([
    { column: "actorIdentityId", id: IDENTITY_ID, actorIds: addIds },
    {
      column: "actorUserId",
      id: "other-user",
      actorIds: { userIds: ["other-user"], groupIds: [], machineIdentityIds: [] }
    }
  ])("revokes sessions tied to the removed member's GitHub grants ($column)", async ({ column, id, actorIds }) => {
    const { service, deps, txs } = buildService({
      identityProjectId: null,
      productMemberships: [{ id: "mem-1", actorIdentityId: null, [column]: id }],
      adminMembershipIds: ["mem-other"]
    });
    deps.membershipDAL.delete.mockResolvedValueOnce([
      { id: "github-grant", scopeResourceType: ResourceType.AgentVaultAccessBundle },
      { id: "regular-grant", scopeResourceType: ResourceType.AgentVaultService }
    ]);

    await service.revokeProductMembers({ projectId: PROJECT_ID, ...actorIds, ctx });

    expect(deps.agentVaultGitHubService.revokeForGrants).toHaveBeenCalledWith(["github-grant"], txs[0]);
    expect(deps.agentVaultGitHubService.revokeSessionCredentials).toHaveBeenCalledWith(["github-session"]);
  });

  // A sub-organization reaches one of its parent's groups through a membership of its own, and the group
  // row keeps pointing at the parent. Judging it by that row refused every linked group.
  test("accepts a group the organization reaches but does not own", async () => {
    const { service, deps } = buildService();

    const { members } = await service.addProductMembers({
      projectId: PROJECT_ID,
      userIds: [],
      machineIdentityIds: [],
      groupIds: [GROUP_ID],
      emails: [],
      role: ProjectMembershipRole.Member,
      ctx
    });

    expect(members[0]).toMatchObject({ type: AgentVaultMemberType.Group, id: GROUP_ID, addedAt: INSERTED_AT });
    expect(deps.membershipDAL.find).toHaveBeenCalledWith(
      expect.objectContaining({ scope: AccessScope.Organization, $in: { actorGroupId: [GROUP_ID] } })
    );
  });

  test("refuses a group the organization does not reach at all", async () => {
    const { service, deps } = buildService();
    deps.membershipDAL.find.mockResolvedValue([]);

    await expect(
      service.addProductMembers({
        projectId: PROJECT_ID,
        userIds: [],
        machineIdentityIds: [],
        groupIds: [GROUP_ID],
        emails: [],
        role: ProjectMembershipRole.Member,
        ctx
      })
    ).rejects.toThrow("not found");

    expect(deps.membershipDAL.insertMany).not.toHaveBeenCalled();
  });

  // Reaching the organization through a group is how a sub-org is given a parent group's members. They
  // reach Agent Vault the same way, by the group being a member, so neither is individually assignable.
  // Authentication resolves them through the group and is deliberately untouched by this.
  test("accepts an actor whose organization access comes only from a group", async () => {
    const { service, deps } = buildService({ groupReachableIds: [OTHER_USER_ID] });
    deps.membershipDAL.find.mockResolvedValue([]);

    await service.addProductMembers({
      projectId: PROJECT_ID,
      userIds: [OTHER_USER_ID],
      machineIdentityIds: [],
      groupIds: [],
      emails: [],
      role: ProjectMembershipRole.Member,
      ctx
    });

    expect(deps.membershipDAL.insertMany).toHaveBeenCalledWith(
      [expect.objectContaining({ actorUserId: OTHER_USER_ID })],
      expect.anything()
    );
  });

  test("refuses an actor the organization does not reach at all", async () => {
    const { service, deps } = buildService();
    deps.membershipDAL.find.mockResolvedValue([]);

    await expect(
      service.addProductMembers({
        projectId: PROJECT_ID,
        userIds: [OTHER_USER_ID],
        machineIdentityIds: [],
        groupIds: [],
        emails: [],
        role: ProjectMembershipRole.Member,
        ctx
      })
    ).rejects.toThrow("is not a member of this organization");

    expect(deps.membershipDAL.insertMany).not.toHaveBeenCalled();
  });

  test("refuses an actor whose organization membership is deactivated", async () => {
    const { service, deps } = buildService();
    deps.membershipDAL.find.mockResolvedValue([{ id: "org-mem", actorUserId: OTHER_USER_ID, isActive: false }]);

    await expect(
      service.addProductMembers({
        projectId: PROJECT_ID,
        userIds: [OTHER_USER_ID],
        machineIdentityIds: [],
        groupIds: [],
        emails: [],
        role: ProjectMembershipRole.Member,
        ctx
      })
      // Named as deactivated rather than missing, because reactivating is the remedy, not inviting.
    ).rejects.toThrow("is deactivated in this organization");

    expect(deps.membershipDAL.insertMany).not.toHaveBeenCalled();
  });

  // A batch holding both kinds names both, so fixing one and retrying is not how you discover the other.
  test("names the deactivated and the non-member in one refusal", async () => {
    const { service, deps } = buildService();
    deps.membershipDAL.find.mockResolvedValue([{ id: "org-mem", actorUserId: OTHER_USER_ID, isActive: false }]);

    await expect(
      service.addProductMembers({
        projectId: PROJECT_ID,
        userIds: [OTHER_USER_ID, THIRD_USER_ID],
        machineIdentityIds: [],
        groupIds: [],
        emails: [],
        role: ProjectMembershipRole.Member,
        ctx
      })
    ).rejects.toThrow(/is deactivated in this organization[\s\S]*is not a member of this organization/);

    expect(deps.membershipDAL.insertMany).not.toHaveBeenCalled();
  });

  // The name lookup is not org-scoped, so resolving an outsider would hand back another tenant's email and
  // tell a real id apart from a made-up one. Only the deactivated, who are in this org, get a name.
  test("never names an actor from outside the organization", async () => {
    const { service, deps } = buildService();
    deps.membershipDAL.find.mockResolvedValue([]);
    deps.userDAL.find.mockResolvedValue([{ id: OTHER_USER_ID, username: "sam@othercompany.com" }]);

    const refusal = service.addProductMembers({
      projectId: PROJECT_ID,
      userIds: [OTHER_USER_ID],
      machineIdentityIds: [],
      groupIds: [],
      emails: [],
      role: ProjectMembershipRole.Member,
      ctx
    });

    await expect(refusal).rejects.toThrow(`'${OTHER_USER_ID}' is not a member of this organization`);
    await expect(refusal).rejects.not.toThrow("sam@othercompany.com");
  });

  test("names a deactivated member, who is in this organization", async () => {
    const { service, deps } = buildService();
    deps.membershipDAL.find.mockResolvedValue([{ id: "org-mem", actorUserId: OTHER_USER_ID, isActive: false }]);
    deps.userDAL.find.mockResolvedValue([{ id: OTHER_USER_ID, username: "bob@test.local" }]);

    await expect(
      service.addProductMembers({
        projectId: PROJECT_ID,
        userIds: [OTHER_USER_ID],
        machineIdentityIds: [],
        groupIds: [],
        emails: [],
        role: ProjectMembershipRole.Member,
        ctx
      })
    ).rejects.toThrow("'bob@test.local' is deactivated in this organization");
  });

  test("reads correctly for several outsiders", async () => {
    const { service, deps } = buildService();
    deps.membershipDAL.find.mockResolvedValue([]);

    await expect(
      service.addProductMembers({
        projectId: PROJECT_ID,
        userIds: [OTHER_USER_ID, THIRD_USER_ID],
        machineIdentityIds: [],
        groupIds: [],
        emails: [],
        role: ProjectMembershipRole.Member,
        ctx
      })
    ).rejects.toThrow("are not members of this organization. Invite them to the organization first.");
  });

  // A group whose organization membership was deactivated must not be restorable by adding it again.
  test("refuses a group whose organization membership is deactivated", async () => {
    const { service, deps } = buildService();
    deps.membershipDAL.find.mockResolvedValue([{ id: "org-mem", actorGroupId: GROUP_ID, isActive: false }]);

    await expect(
      service.addProductMembers({
        projectId: PROJECT_ID,
        userIds: [],
        machineIdentityIds: [],
        groupIds: [GROUP_ID],
        emails: [],
        role: ProjectMembershipRole.Member,
        ctx
      })
    ).rejects.toThrow("not found");

    expect(deps.membershipDAL.insertMany).not.toHaveBeenCalled();
  });

  test("refuses to change your own role", async () => {
    const { service, deps } = buildService();

    await expect(
      service.updateProductMemberRoles({
        projectId: PROJECT_ID,
        userIds: [OTHER_USER_ID, ACTOR_ID],
        groupIds: [],
        machineIdentityIds: [],
        role: ProjectMembershipRole.Member,
        ctx
      })
    ).rejects.toThrow("your own role");

    expect(deps.membershipRoleDAL.insertMany).not.toHaveBeenCalled();
  });

  test("still changes someone else's role", async () => {
    const { service, deps } = buildService({
      productMemberships: [{ id: "mem-1" }],
      adminMembershipIds: ["mem-other"]
    });

    const { members, skipped } = await service.updateProductMemberRoles({
      projectId: PROJECT_ID,
      userIds: [],
      groupIds: [],
      machineIdentityIds: [IDENTITY_ID],
      role: ProjectMembershipRole.Member,
      ctx
    });

    expect(members).toMatchObject([{ type: AgentVaultMemberType.MachineIdentity, role: ProjectMembershipRole.Member }]);
    expect(skipped).toEqual([]);
    expect(deps.membershipRoleDAL.insertMany).toHaveBeenCalledWith(
      [{ membershipId: "mem-1", role: ProjectMembershipRole.Member }],
      expect.anything()
    );
    // A demoted admin no longer reaches the bundles they hold no grant on.
    expect(deps.agentVaultPersonalValueDAL.deleteForActorsWithoutGrant).toHaveBeenCalledWith(
      { projectId: PROJECT_ID, accessBundleId: undefined, userIds: [], identityIds: [IDENTITY_ID] },
      expect.anything()
    );
  });

  test("skips a member who already has the role instead of rewriting it", async () => {
    const { service, deps } = buildService({
      productMemberships: [{ id: "mem-other" }],
      adminMembershipIds: ["mem-other"]
    });

    const { members, skipped } = await service.updateProductMemberRoles({
      projectId: PROJECT_ID,
      userIds: [],
      groupIds: [],
      machineIdentityIds: [IDENTITY_ID],
      role: ProjectMembershipRole.Admin,
      ctx
    });

    expect(members).toEqual([]);
    expect(skipped).toMatchObject([{ type: AgentVaultMemberType.MachineIdentity, id: IDENTITY_ID }]);
    expect(deps.membershipRoleDAL.delete).not.toHaveBeenCalled();
  });

  test("a batch changes the members it can and reports the rest as skipped", async () => {
    const { service, deps } = buildService({
      productMemberships: [{ id: "mem-identity" }, { id: "mem-group", actorIdentityId: null, actorGroupId: GROUP_ID }],
      adminMembershipIds: ["mem-group"]
    });

    const { members, skipped } = await service.updateProductMemberRoles({
      projectId: PROJECT_ID,
      userIds: [OTHER_USER_ID],
      groupIds: [GROUP_ID],
      machineIdentityIds: [IDENTITY_ID],
      role: ProjectMembershipRole.Admin,
      ctx
    });

    expect(members).toEqual([
      expect.objectContaining({ type: AgentVaultMemberType.MachineIdentity, id: IDENTITY_ID, role: "admin" })
    ]);
    expect(skipped).toHaveLength(2);
    expect(skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: AgentVaultMemberType.User, id: OTHER_USER_ID }),
        expect.objectContaining({ type: AgentVaultMemberType.Group, id: GROUP_ID })
      ])
    );
    expect(deps.membershipRoleDAL.delete).toHaveBeenCalledWith(
      { $in: { membershipId: ["mem-identity"] } },
      expect.anything()
    );
    expect(deps.membershipRoleDAL.insertMany).toHaveBeenCalledWith(
      [{ membershipId: "mem-identity", role: ProjectMembershipRole.Admin }],
      expect.anything()
    );
    // A promotion takes nothing away, so nothing is cleared.
    expect(deps.agentVaultPersonalValueDAL.deleteForActorsWithoutGrant).not.toHaveBeenCalled();
  });

  test("refuses one batch that would demote every remaining admin", async () => {
    const { service, deps, txs } = buildService({
      productMemberships: [{ id: "mem-identity" }, { id: "mem-group", actorIdentityId: null, actorGroupId: GROUP_ID }]
    });

    await expect(
      service.updateProductMemberRoles({
        projectId: PROJECT_ID,
        userIds: [],
        groupIds: [GROUP_ID],
        machineIdentityIds: [IDENTITY_ID],
        role: ProjectMembershipRole.Member,
        ctx
      })
    ).rejects.toThrow("must keep at least one admin");

    expect(txs[0].chain.whereNotIn).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(["mem-identity", "mem-group"])
    );
    expect(deps.membershipRoleDAL.delete).not.toHaveBeenCalled();
    expect(deps.membershipRoleDAL.insertMany).not.toHaveBeenCalled();
  });
});

describe("member changes take the action on each kind they name", () => {
  // Can manage machine identities and read users, but can't add, change or remove users or groups.
  const identityManager = [
    ...[
      ProjectPermissionIdentityActions.Read,
      ProjectPermissionIdentityActions.Create,
      ProjectPermissionIdentityActions.Edit,
      ProjectPermissionIdentityActions.Delete
    ].map((action) => ({ action, subject: ProjectPermissionSub.Identity })),
    { action: ProjectPermissionMemberActions.Read, subject: ProjectPermissionSub.Member }
  ];
  const withoutIdentity = { userIds: [], groupIds: [], machineIdentityIds: [] };

  const identityRoleAssigner = [
    ...identityManager,
    { action: ProjectPermissionIdentityActions.AssignRole, subject: ProjectPermissionSub.Identity }
  ];

  test("adds, re-roles and removes an identity with the identity actions and assign-role", async () => {
    const { service, deps } = buildService({
      productMemberships: [{ id: "mem-1" }],
      adminMembershipIds: ["mem-other"],
      rules: identityRoleAssigner,
      shouldUseNewPrivilegeSystem: true
    });

    await service.addProductMembers({
      projectId: PROJECT_ID,
      ...addIds,
      role: ProjectMembershipRole.Member,
      ctx: ctxWith(true)
    });
    await service.updateProductMemberRoles({
      projectId: PROJECT_ID,
      ...addIds,
      role: ProjectMembershipRole.Admin,
      ctx: ctxWith(true)
    });
    await service.revokeProductMembers({ projectId: PROJECT_ID, ...addIds, ctx: ctxWith(true) });
    expect(deps.membershipDAL.delete).toHaveBeenCalled();
  });

  test.each([
    ["a user by id", { ...withoutIdentity, userIds: [OTHER_USER_ID] }],
    ["a user by email", { ...withoutIdentity, emails: ["someone@example.com"] }],
    ["a group", { ...withoutIdentity, groupIds: [GROUP_ID] }],
    ["an identity alongside a user", { ...addIds, userIds: [OTHER_USER_ID] }]
  ])("refuses to add %s without that kind's create", async (_label, ids) => {
    const { service, deps } = buildService({ rules: identityManager });

    await expect(
      service.addProductMembers({ projectId: PROJECT_ID, emails: [], ...ids, role: ProjectMembershipRole.Member, ctx })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(deps.membershipDAL.insertMany).not.toHaveBeenCalled();
  });

  test("refuses to re-role or remove a user without the user actions", async () => {
    const { service, deps } = buildService({ rules: identityManager });
    const users = { ...withoutIdentity, userIds: [OTHER_USER_ID] };

    await expect(
      service.updateProductMemberRoles({ projectId: PROJECT_ID, ...users, role: ProjectMembershipRole.Admin, ctx })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(service.revokeProductMembers({ projectId: PROJECT_ID, ...users, ctx })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
    expect(deps.membershipDAL.delete).not.toHaveBeenCalled();
  });

  test("lists as addable only the kinds the caller can both read and add", async () => {
    const { service, deps } = buildService({ rules: identityManager });

    await service.listAvailableProductMembers({ projectId: PROJECT_ID, limit: 10, offset: 0, ctx });
    expect(deps.agentVaultMemberDAL.findAvailableActors).toHaveBeenCalledWith(
      expect.objectContaining({ actorTypes: [AgentVaultMemberType.MachineIdentity] })
    );

    await expect(
      service.listAvailableProductMembers({
        projectId: PROJECT_ID,
        actorType: AgentVaultMemberType.User,
        limit: 10,
        offset: 0,
        ctx
      })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("assigning a role is bounded like Secrets Management's membership routes", () => {
  const identityManager = [
    ProjectPermissionIdentityActions.Read,
    ProjectPermissionIdentityActions.Create,
    ProjectPermissionIdentityActions.Edit,
    ProjectPermissionIdentityActions.Delete
  ].map((action) => ({ action, subject: ProjectPermissionSub.Identity }));

  test.each([true, false])(
    "without assign-role, a role that manages identities can't add, promote, demote or remove one (new system: %s)",
    async (shouldUseNewPrivilegeSystem) => {
      const { service, deps } = buildService({
        productMemberships: [{ id: "mem-1" }],
        adminMembershipIds: ["mem-1", "mem-other"],
        rules: identityManager,
        shouldUseNewPrivilegeSystem
      });

      await expect(
        service.addProductMembers({
          projectId: PROJECT_ID,
          ...addIds,
          role: ProjectMembershipRole.Admin,
          ctx: ctxWith(shouldUseNewPrivilegeSystem)
        })
      ).rejects.toThrow("Failed to add the member with this role");
      await expect(
        service.updateProductMemberRoles({
          projectId: PROJECT_ID,
          ...addIds,
          role: ProjectMembershipRole.Member,
          ctx: ctxWith(shouldUseNewPrivilegeSystem)
        })
      ).rejects.toThrow("Failed to change the role of a more privileged member");
      await expect(
        service.revokeProductMembers({ projectId: PROJECT_ID, ...addIds, ctx: ctxWith(shouldUseNewPrivilegeSystem) })
      ).rejects.toThrow("Failed to remove a more privileged member");
      expect(deps.membershipDAL.insertMany).not.toHaveBeenCalled();
      expect(deps.membershipRoleDAL.insertMany).not.toHaveBeenCalled();
      expect(deps.membershipDAL.delete).not.toHaveBeenCalled();
    }
  );

  test.each([true, false])(
    "an Agent Vault admin still promotes (new system: %s)",
    async (shouldUseNewPrivilegeSystem) => {
      const { service, deps } = buildService({
        productMemberships: [{ id: "mem-1" }],
        adminMembershipIds: ["mem-other"],
        shouldUseNewPrivilegeSystem
      });
      await service.updateProductMemberRoles({
        projectId: PROJECT_ID,
        ...addIds,
        role: ProjectMembershipRole.Admin,
        ctx: ctxWith(shouldUseNewPrivilegeSystem)
      });
      expect(deps.membershipRoleDAL.insertMany).toHaveBeenCalled();
    }
  );
});
