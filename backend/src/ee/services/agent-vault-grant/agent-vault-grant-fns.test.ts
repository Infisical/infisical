import { describe, expect, test } from "vitest";

import { ResourceType, TMemberships } from "@app/db/schemas";

import { agentVaultActorKey } from "../agent-vault/agent-vault-actor-name-fns";
import { AgentVaultMemberType } from "../agent-vault/agent-vault-enums";
import { otherAccessOf } from "./agent-vault-grant-fns";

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
