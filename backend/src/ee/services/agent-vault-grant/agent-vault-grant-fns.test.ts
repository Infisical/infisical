import { describe, expect, test, vi } from "vitest";

import { AccessScope, ResourceType, TMemberships } from "@app/db/schemas";
import { BadRequestError } from "@app/lib/errors";

import { agentVaultActorKey } from "../agent-vault/agent-vault-actor-name-fns";
import { AgentVaultMemberType } from "../agent-vault/agent-vault-enums";
import { agentVaultGrantFnsFactory, otherAccessOf, requestedGrantActors } from "./agent-vault-grant-fns";

const PAYMENTS = { id: "bundle-payments", name: "payments" };
const ONCALL = { id: "bundle-oncall", name: "on-call" };
const RELEASE = { id: "bundle-release", name: "release" };

const user = { type: AgentVaultMemberType.User, id: "user-1" };
const otherUser = { type: AgentVaultMemberType.User, id: "user-2" };
const identity = { type: AgentVaultMemberType.MachineIdentity, id: "identity-1" };
const platform = { type: AgentVaultMemberType.Group, id: "group-platform" };
const support = { type: AgentVaultMemberType.Group, id: "group-support" };

const grant = (
  resourceType: ResourceType,
  resourceId: string,
  actor: Partial<Pick<TMemberships, "actorUserId" | "actorIdentityId" | "actorGroupId">>
) => ({ scopeResourceType: resourceType, scopeResourceId: resourceId, ...actor }) as TMemberships;

const bundleGrant = (bundleId: string, actor: Parameters<typeof grant>[2]) =>
  grant(ResourceType.AgentVaultAccessBundle, bundleId, actor);

const serviceGrant = (actor: Parameters<typeof grant>[2]) => grant(ResourceType.AgentVaultService, "service-1", actor);

describe("otherAccessOf", () => {
  test("a user reaches the item through bundles granted to them or to their groups, and no others", () => {
    const [result] = otherAccessOf([user], {
      bundles: [ONCALL, PAYMENTS, RELEASE],
      bundleGrants: [
        bundleGrant(PAYMENTS.id, { actorUserId: user.id }),
        bundleGrant(ONCALL.id, { actorGroupId: platform.id }),
        bundleGrant(RELEASE.id, { actorUserId: otherUser.id }),
        bundleGrant(RELEASE.id, { actorGroupId: support.id })
      ],
      itemGrants: [],
      groupIdsByMember: new Map([[agentVaultActorKey(user), [platform.id]]]),
      groupNameById: new Map(),
      adminHolderKeys: new Set()
    });

    expect(result.otherAccess).toEqual({ isAdmin: false, accessBundles: [ONCALL, PAYMENTS], groups: [] });
  });

  test("a group that holds a direct grant on the item is listed for its members, by name", () => {
    const [userResult, identityResult] = otherAccessOf([user, identity], {
      bundles: [],
      bundleGrants: [],
      itemGrants: [serviceGrant({ actorGroupId: support.id }), serviceGrant({ actorGroupId: platform.id })],
      groupIdsByMember: new Map([
        [agentVaultActorKey(user), [support.id, platform.id]],
        [agentVaultActorKey(identity), [platform.id]]
      ]),
      groupNameById: new Map([
        [platform.id, "Platform"],
        [support.id, "Support"]
      ]),
      adminHolderKeys: new Set()
    });

    expect(userResult.otherAccess.groups).toEqual([
      { id: platform.id, name: "Platform" },
      { id: support.id, name: "Support" }
    ]);
    expect(identityResult.otherAccess.groups).toEqual([{ id: platform.id, name: "Platform" }]);
  });

  test("a group row counts only its own bundle grants, and a member's own direct grant isn't other access", () => {
    const [groupResult, userResult] = otherAccessOf([platform, user], {
      bundles: [PAYMENTS, RELEASE],
      bundleGrants: [
        bundleGrant(PAYMENTS.id, { actorGroupId: platform.id }),
        bundleGrant(RELEASE.id, { actorGroupId: support.id })
      ],
      itemGrants: [serviceGrant({ actorGroupId: platform.id }), serviceGrant({ actorUserId: user.id })],
      groupIdsByMember: new Map(),
      groupNameById: new Map([[platform.id, "Platform"]]),
      adminHolderKeys: new Set()
    });

    expect(groupResult.otherAccess).toEqual({ isAdmin: false, accessBundles: [PAYMENTS], groups: [] });
    expect(userResult.otherAccess).toEqual({ isAdmin: false, accessBundles: [], groups: [] });
  });

  test("the member's own fields are kept", () => {
    const grantedAt = new Date();
    const [result] = otherAccessOf([{ ...user, grantedAt }], {
      bundles: [],
      bundleGrants: [],
      itemGrants: [],
      groupIdsByMember: new Map(),
      groupNameById: new Map(),
      adminHolderKeys: new Set()
    });

    expect(result).toEqual({ ...user, grantedAt, otherAccess: { isAdmin: false, accessBundles: [], groups: [] } });
  });

  test("a member is an admin when they or a group they're in holds an admin role", () => {
    const [direct, viaGroup, neither] = otherAccessOf([user, identity, otherUser], {
      bundles: [],
      bundleGrants: [],
      itemGrants: [],
      groupIdsByMember: new Map([[agentVaultActorKey(identity), [platform.id]]]),
      groupNameById: new Map(),
      adminHolderKeys: new Set([agentVaultActorKey(user), agentVaultActorKey(platform)])
    });

    expect(direct.otherAccess.isAdmin).toBe(true);
    expect(viaGroup.otherAccess.isAdmin).toBe(true);
    expect(neither.otherAccess.isAdmin).toBe(false);
  });
});

describe("requestedGrantActors", () => {
  test("lowercases each id and names an actor once, however its id was cased", () => {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    expect(
      requestedGrantActors({ userIds: [id.toUpperCase(), id], groupIds: [], machineIdentityIds: [id.toUpperCase()] })
    ).toEqual([
      { actorColumn: "actorUserId", actorId: id },
      { actorColumn: "actorIdentityId", actorId: id }
    ]);
  });
});

describe("assertActorsInProject", () => {
  const MEMBER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const OUTSIDER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  // Matches ids in any case, as Postgres does for a uuid column, and returns them as stored.
  const buildFns = (memberIds: string[]) => {
    const isMember = (id: string) => memberIds.includes(id.toLowerCase());
    const membershipDAL = {
      find: vi.fn(async (filter: { scope: string; $in?: { actorUserId?: string[] } }) =>
        filter.scope === AccessScope.Project
          ? (filter.$in?.actorUserId ?? []).filter(isMember).map((id) => ({ actorUserId: id.toLowerCase() }))
          : []
      ),
      findOne: vi.fn(async (filter: { actorUserId?: string }) =>
        filter.actorUserId && isMember(filter.actorUserId) ? { actorUserId: filter.actorUserId.toLowerCase() } : null
      ),
      insertMany: vi.fn(),
      delete: vi.fn(),
      transaction: vi.fn()
    };
    const fns = agentVaultGrantFnsFactory({
      membershipDAL,
      membershipRoleDAL: { insertMany: vi.fn() },
      userGroupMembershipDAL: { find: vi.fn(async () => []) },
      identityGroupMembershipDAL: { find: vi.fn(async () => []) },
      userDAL: { find: vi.fn(async () => []) },
      groupDAL: { find: vi.fn(async () => []) },
      machineIdentityService: { findByIds: vi.fn(async () => []) }
    } as unknown as Parameters<typeof agentVaultGrantFnsFactory>[0]);
    return { fns, membershipDAL };
  };

  test("an outsider named after a member sent in capitals is still refused", async () => {
    const { fns } = buildFns([MEMBER]);
    const actors = requestedGrantActors({
      userIds: [MEMBER.toUpperCase(), OUTSIDER],
      groupIds: [],
      machineIdentityIds: []
    });

    await expect(
      fns.assertActorsInProject({ projectId: "project-1", resourceNoun: "service", actors })
    ).rejects.toThrow(`The user '${OUTSIDER}' is not a member of this Agent Vault project.`);
  });

  test("an actor the batch lookup misses is refused even when the single re-check finds them", async () => {
    const { fns } = buildFns([MEMBER]);
    const actors = [{ actorColumn: "actorUserId" as const, actorId: MEMBER.toUpperCase() }];

    await expect(
      fns.assertActorsInProject({ projectId: "project-1", resourceNoun: "service", actors })
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("members alone pass", async () => {
    const { fns } = buildFns([MEMBER]);
    const actors = requestedGrantActors({ userIds: [MEMBER.toUpperCase()], groupIds: [], machineIdentityIds: [] });

    await expect(
      fns.assertActorsInProject({ projectId: "project-1", resourceNoun: "service", actors })
    ).resolves.toBeUndefined();
  });
});
