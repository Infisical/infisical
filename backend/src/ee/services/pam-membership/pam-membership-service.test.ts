import knex, { Knex } from "knex";
import { describe, expect, test, vi } from "vitest";

import { AccessScope } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ProjectPermissionMemberActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { ExternalIdentity } from "@app/domains/platform/user-accounts/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { PamProductRole } from "../pam/pam-enums";
import { pamMembershipServiceFactory } from "./pam-membership-service";

const capConfig = vi.hoisted(() => ({ isCloud: true }));

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), isCloud: capConfig.isCloud }) };
});

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";
const IDENTIFIER = "m249913@one.example.com";

const ctx = {
  actor: { principal: { type: ActorType.USER, id: "actor-1" }, org: { id: ORG_ID } }
} as unknown as Parameters<ReturnType<typeof pamMembershipServiceFactory>["addProductUserMembers"]>[0];

const user = (id: string, username: string) => ({ id, username, isGhost: false });

describe("pamMembership product admin retention", () => {
  const buildRemovalService = (adminCount: number) => {
    const query = knex({ client: "pg" }).queryBuilder();
    vi.spyOn(query, "first")
      .mockResolvedValueOnce({ count: String(adminCount) })
      .mockResolvedValue({ count: "1" });
    const tx = Object.assign(
      vi.fn(() => query),
      { raw: vi.fn().mockResolvedValue(undefined) }
    ) as unknown as Knex;
    const deps = {
      projectPermissionService: { getProjectPermission: vi.fn().mockResolvedValue({ hasRole: () => true }) },
      membershipDAL: {
        find: vi.fn().mockResolvedValue([{ id: "membership-1" }]),
        transaction: vi.fn((cb: (trx: Knex) => unknown) => cb(tx)),
        deleteById: vi.fn()
      },
      membershipRoleDAL: {
        find: vi.fn().mockResolvedValue([{ role: PamProductRole.Admin }]),
        update: vi.fn(),
        delete: vi.fn()
      }
    };
    return {
      service: pamMembershipServiceFactory(deps as unknown as Parameters<typeof pamMembershipServiceFactory>[0]),
      deps,
      tx
    };
  };

  test("refuses last-admin removal before deleting any roles or membership", async () => {
    const { service, deps } = buildRemovalService(0);
    await expect(service.removeProductMember({ ...ctx, projectId: PROJECT_ID, userId: "other-user" })).rejects.toThrow(
      "Privileged Access Manager must keep at least one admin"
    );
    expect(deps.membershipRoleDAL.delete).not.toHaveBeenCalled();
    expect(deps.membershipDAL.deleteById).not.toHaveBeenCalled();
  });

  test("refuses last-admin demotion before changing the role", async () => {
    const { service, deps } = buildRemovalService(0);
    await expect(
      service.updateProductMemberRole({
        ...ctx,
        projectId: PROJECT_ID,
        userId: "other-user",
        role: PamProductRole.Member
      })
    ).rejects.toThrow("Privileged Access Manager must keep at least one admin");
    expect(deps.membershipRoleDAL.update).not.toHaveBeenCalled();
  });

  test("allows demotion when another admin remains, in the guard transaction", async () => {
    const { service, deps, tx } = buildRemovalService(1);
    await service.updateProductMemberRole({
      ...ctx,
      projectId: PROJECT_ID,
      userId: "other-user",
      role: PamProductRole.Member
    });
    expect(deps.membershipRoleDAL.update).toHaveBeenCalledWith(
      { membershipId: "membership-1" },
      { role: PamProductRole.Member },
      tx
    );
    expect(tx.raw).toHaveBeenCalled();
  });
});

// Only the collaborators addProductUserMembers touches on the add path; everything else is left
// undefined so an unexpected reach shows up as a crash rather than a silent pass.
const buildService = ({
  usersByUsername = [] as ReturnType<typeof user>[],
  aliases = [] as { externalId: string; userId: string }[],
  orgMemberUserIds = [] as string[]
} = {}) => {
  const created: { actorUserId: string; role: string }[] = [];
  const deps = {
    projectPermissionService: { getProjectPermission: vi.fn().mockResolvedValue({ hasRole: () => true }) },
    userDAL: {
      find: vi.fn(({ $in }: { $in: { username?: string[]; id?: string[] } }) => {
        if ($in.username) return Promise.resolve(usersByUsername.filter((u) => $in.username!.includes(u.username)));
        return Promise.resolve(usersByUsername.filter((u) => $in.id!.includes(u.id)));
      })
    },
    federatedAccountService: {
      queryOrgMemberAccounts: vi.fn(
        async ({ identifiers }: { identifiers: string[]; orgId: string; rootOrgId?: string | null }) => {
          const { userIdByIdentifier, ambiguousIdentifiers } = ExternalIdentity.resolveAliasUserIds({
            identifiers,
            aliases
          });
          const resolved = new Map<string, ReturnType<typeof user>>();
          userIdByIdentifier.forEach((userId, identifier) => {
            const found = usersByUsername.find((candidate) => candidate.id === userId);
            if (found) resolved.set(identifier, found);
          });
          return { resolved, ambiguousIdentifiers };
        }
      )
    },
    orgDAL: {
      findById: vi.fn().mockResolvedValue({ id: ORG_ID, rootOrgId: null }),
      lockActorsForOrgAccess: vi.fn().mockResolvedValue(undefined),
      findActorsWithActiveOrgAccess: vi.fn(({ userIds }: { userIds: string[] }) =>
        Promise.resolve({
          userIds: new Set(userIds.filter((id) => orgMemberUserIds.includes(id))),
          identityIds: new Set<string>()
        })
      )
    },
    membershipDAL: {
      find: vi.fn(({ scope }: { scope: string }) =>
        Promise.resolve(scope === AccessScope.Organization ? orgMemberUserIds.map((id) => ({ actorUserId: id })) : [])
      ),
      transaction: vi.fn((cb: (tx: unknown) => unknown) => Promise.resolve(cb({}))),
      create: vi.fn(({ actorUserId }: { actorUserId: string }) =>
        Promise.resolve({ id: `mem-${actorUserId}`, actorUserId, createdAt: new Date() })
      )
    },
    membershipRoleDAL: {
      create: vi.fn(({ role }: { role: string }) => {
        created.push({ actorUserId: "", role });
        return Promise.resolve({ role });
      })
    },
    projectAccessRequestDAL: { delete: vi.fn().mockResolvedValue(undefined) },
    usageMeteringService: { emit: vi.fn() }
  };

  const service = pamMembershipServiceFactory(deps as unknown as Parameters<typeof pamMembershipServiceFactory>[0]);
  return { service, deps };
};

const add = (service: ReturnType<typeof buildService>["service"], emails: string[]) =>
  service.addProductUserMembers({
    ...ctx,
    projectId: PROJECT_ID,
    userIds: [],
    emails,
    role: PamProductRole.Member
  });

describe("pamMembership addProductUserMembers", () => {
  // The invite this call accompanies resolves IdP identifiers through SSO aliases, so PAM has to
  // as well; otherwise it rejects the very user the org invite just added.
  test("attaches a member named by an IdP identifier that only their SSO alias carries", async () => {
    const member = user("user-1", "robert@example.com");
    const { service, deps } = buildService({
      usersByUsername: [member],
      aliases: [{ externalId: IDENTIFIER, userId: member.id }],
      orgMemberUserIds: [member.id]
    });

    const { memberships } = await add(service, [IDENTIFIER]);

    expect(memberships).toHaveLength(1);
    expect(memberships[0].userId).toBe(member.id);
    // The org scope is the security boundary, so assert it rather than just the outcome.
    expect(deps.federatedAccountService.queryOrgMemberAccounts).toHaveBeenCalledWith({
      identifiers: [IDENTIFIER],
      orgId: ORG_ID,
      rootOrgId: null
    });
  });

  test("names the same person by both email and identifier without attaching them twice", async () => {
    const member = user("user-1", "robert@example.com");
    const { service } = buildService({
      usersByUsername: [member],
      aliases: [{ externalId: IDENTIFIER, userId: member.id }],
      orgMemberUserIds: [member.id]
    });

    const { memberships } = await add(service, [member.username, IDENTIFIER]);

    expect(memberships).toHaveLength(1);
  });

  test("refuses an identifier that reaches two accounts rather than guessing", async () => {
    const one = user("user-1", "one@example.com");
    const two = user("user-2", "two@example.com");
    const { service } = buildService({
      usersByUsername: [one, two],
      aliases: [
        { externalId: IDENTIFIER, userId: one.id },
        { externalId: IDENTIFIER, userId: two.id }
      ],
      orgMemberUserIds: [one.id, two.id]
    });

    await expect(add(service, [IDENTIFIER])).rejects.toThrow("match more than one SSO account");
  });

  test("still rejects an identifier nothing resolves, naming what the caller sent", async () => {
    const { service } = buildService();

    await expect(add(service, [IDENTIFIER])).rejects.toThrow(`'${IDENTIFIER}'`);
  });
});

describe("pamMembership member lists", () => {
  const buildListService = (rules: { action: string; subject: string }[]) => {
    const createdAt = new Date();
    const deps = {
      projectPermissionService: {
        getProjectPermission: vi.fn().mockResolvedValue(Permission.fromRules({ rules: rules as never }))
      },
      membershipDAL: {
        find: vi.fn().mockResolvedValue([
          { id: "mem-1", actorUserId: "user-1", isActive: true, createdAt },
          { id: "mem-2", actorUserId: "user-2", isActive: true, createdAt },
          { id: "mem-3", actorGroupId: "group-1", isActive: true, createdAt },
          { id: "mem-4", actorIdentityId: "identity-1", isActive: true, createdAt }
        ])
      },
      membershipRoleDAL: { find: vi.fn().mockResolvedValue([{ role: PamProductRole.Member }]) },
      userDAL: {
        find: vi.fn().mockResolvedValue([
          { id: "user-1", email: "robert@example.com", username: "robert" },
          { id: "user-2", email: null, username: "ldap-user" }
        ])
      }
    };
    return {
      service: pamMembershipServiceFactory(deps as unknown as Parameters<typeof pamMembershipServiceFactory>[0]),
      deps
    };
  };

  test("returns each user member's email and username from one batched lookup", async () => {
    const { service, deps } = buildListService([
      { action: ProjectPermissionMemberActions.Read, subject: ProjectPermissionSub.Member }
    ]);

    const members = await service.listProductMembers({ ...ctx, projectId: PROJECT_ID });

    expect(deps.userDAL.find).toHaveBeenCalledTimes(1);
    expect(deps.userDAL.find).toHaveBeenCalledWith({ $in: { id: ["user-1", "user-2"] } });
    expect(members.map(({ email, username }) => ({ email, username }))).toEqual([
      { email: "robert@example.com", username: "robert" },
      { email: null, username: "ldap-user" },
      { email: null, username: null },
      { email: null, username: null }
    ]);
  });

  // A delegated OAuth token scoped to secrets:read is left with no member or identity rules.
  test("refuses a caller whose ability cannot read members", async () => {
    const { service, deps } = buildListService([]);

    await expect(service.listProductMembers({ ...ctx, projectId: PROJECT_ID })).rejects.toThrow(PermissionDeniedError);
    await expect(service.listProductIdentityMembers({ ...ctx, projectId: PROJECT_ID })).rejects.toThrow(
      PermissionDeniedError
    );
    expect(deps.membershipDAL.find).not.toHaveBeenCalled();
  });
});

describe("pamMembership member caps", () => {
  const FOLDER_ID = "folder-1";
  const trx = { executionPromise: Promise.resolve() };

  const buildCapService = ({
    cap,
    used,
    isCloud = true,
    lapsed = []
  }: {
    cap: number | null | undefined;
    used: number;
    isCloud?: boolean;
    lapsed?: { actorUserId?: string | null; actorGroupId?: string | null; actorIdentityId?: string | null }[];
  }) => {
    capConfig.isCloud = isCloud;
    const approvalLifecycle = { removeApprover: vi.fn(), removeBypasser: vi.fn() };
    const deps = {
      pamPermissionService: { getPamPermission: vi.fn().mockResolvedValue({ assert: () => undefined }) },
      pamFolderDAL: { findById: vi.fn().mockResolvedValue({ id: FOLDER_ID, projectId: PROJECT_ID }) },
      groupDAL: { findById: vi.fn().mockResolvedValue({ id: "group-1" }) },
      membershipDAL: {
        find: vi
          .fn()
          .mockResolvedValueOnce([{ id: "org-membership" }])
          .mockResolvedValueOnce([{ id: "product-membership" }])
          .mockResolvedValue([]),
        transaction: vi.fn((cb: (trx: unknown) => unknown) => cb(trx)),
        countResourceMembers: vi.fn().mockResolvedValue(used),
        deleteLapsedResourceMembers: vi.fn().mockResolvedValue(lapsed),
        create: vi.fn().mockResolvedValue({ id: "membership-new", createdAt: new Date() })
      },
      membershipRoleDAL: {
        create: vi.fn().mockResolvedValue({ role: "connector", temporaryAccessEndTime: null })
      },
      approvalLifecycle,
      approvalLifecycleService: { within: vi.fn(() => approvalLifecycle) },
      licenseService: new FakeLicenseService().setPlan(ORG_ID, {
        pamMembersPerFolderLimit: cap,
        pamMembersPerAccountLimit: cap
      })
    };
    const service = pamMembershipServiceFactory(deps as unknown as Parameters<typeof pamMembershipServiceFactory>[0]);
    const addToFolder = () =>
      service.addFolderMember({
        ...ctx,
        actor: { ...ctx.actor, org: { id: ORG_ID, rootOrgId: ORG_ID } },
        projectId: PROJECT_ID,
        folderId: FOLDER_ID,
        groupId: "group-1",
        role: "connector",
        expiry: null
      } as never);
    return { deps, addToFolder };
  };

  test("refuses a member once the folder holds as many as its plan allows", async () => {
    const { deps, addToFolder } = buildCapService({ cap: 2, used: 2 });
    await expect(addToFolder()).rejects.toThrow("This folder already has the maximum of 2 members");
    expect(deps.membershipDAL.deleteLapsedResourceMembers).toHaveBeenCalledWith("pam-folder", FOLDER_ID, trx);
    expect(deps.membershipDAL.countResourceMembers).toHaveBeenCalledWith("pam-folder", FOLDER_ID, trx);
    expect(deps.membershipDAL.create).not.toHaveBeenCalled();
  });

  test("clears the folder policy entries of members whose access lapsed", async () => {
    const { deps, addToFolder } = buildCapService({ cap: 2, used: 1, lapsed: [{ actorUserId: "user-gone" }] });
    await addToFolder();
    const subject = { scopeId: FOLDER_ID, userId: "user-gone" };
    expect(deps.approvalLifecycle.removeApprover.mock.calls[0][0]).toMatchObject(subject);
    expect(deps.approvalLifecycle.removeBypasser.mock.calls[0][0]).toMatchObject(subject);
  });

  test("adds a member while the folder is under its cap", async () => {
    const { deps, addToFolder } = buildCapService({ cap: 2, used: 1 });
    await addToFolder();
    expect(deps.membershipDAL.create).toHaveBeenCalledTimes(1);
  });

  test("skips the count when the plan sets no member cap", async () => {
    const { deps, addToFolder } = buildCapService({ cap: undefined, used: 100 });
    await addToFolder();
    expect(deps.membershipDAL.countResourceMembers).not.toHaveBeenCalled();
  });

  test("never caps members on self-hosted", async () => {
    const { deps, addToFolder } = buildCapService({ cap: 1, used: 100, isCloud: false });
    await addToFolder();
    expect(deps.membershipDAL.countResourceMembers).not.toHaveBeenCalled();
    expect(deps.membershipDAL.create).toHaveBeenCalledTimes(1);
  });
});
