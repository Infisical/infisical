import { randomUUID } from "node:crypto";

import { AccessScope } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";

import { GroupMember } from "../models/group-member";
import { TGroupMemberStore } from "../services/dependencies";
import { TGrantSeeder } from "./grant-fixture";
import { InMemoryGrantSeeder } from "./in-memory-grant-seeder";
import { InMemoryGrantStore } from "./in-memory-grant-store";
import { InMemoryGroupMemberStore } from "./in-memory-group-member-store";

// Orgs, users and identities aren't owned by any store here, so each backend creates its own.
export type TGroupMemberStoreFixture = {
  groupMemberStore: TGroupMemberStore;
  seed: TGrantSeeder;
  newOrg: () => Promise<string>;
  newUser: () => Promise<string>;
  newIdentity: (orgId: string) => Promise<string>;
};

export const inMemoryGroupMemberStoreFixture = async (): Promise<TGroupMemberStoreFixture> => {
  const grantStore = new InMemoryGrantStore();
  return {
    groupMemberStore: new InMemoryGroupMemberStore(grantStore),
    seed: new InMemoryGrantSeeder(grantStore),
    newOrg: async () => randomUUID(),
    newUser: async () => randomUUID(),
    newIdentity: async () => randomUUID()
  };
};

const byKey = (members: GroupMember[]) =>
  members
    .map((member) => ({ key: member.actor.key, isPending: member.isPending }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));

export const describeGroupMemberStoreContract = (name: string, setup: () => Promise<TGroupMemberStoreFixture>) => {
  const arrange = async () => {
    const fixture = await setup();
    const orgId = await fixture.newOrg();
    const group = await fixture.seed.group({ orgId });
    return { ...fixture, orgId, group };
  };

  describe(`GroupMemberStore contract (${name})`, () => {
    test("should find inserted users and identities with their pending flag", async () => {
      // Setup
      const { groupMemberStore, group, orgId, newUser, newIdentity } = await arrange();
      const accepted = Actor.user(await newUser());
      const pending = Actor.user(await newUser());
      const identity = Actor.identity(await newIdentity(orgId));
      await groupMemberStore.insert([
        GroupMember.create({ groupId: group.id, actor: accepted, isPending: false }),
        GroupMember.create({ groupId: group.id, actor: pending, isPending: true }),
        GroupMember.create({ groupId: group.id, actor: identity, isPending: false })
      ]);

      // Action
      const found = await groupMemberStore.findMembers({ groupId: group.id, actors: [accepted, pending, identity] });

      // Assert
      expect(byKey(found)).toEqual(
        byKey([
          GroupMember.create({ groupId: group.id, actor: accepted, isPending: false }),
          GroupMember.create({ groupId: group.id, actor: pending, isPending: true }),
          GroupMember.create({ groupId: group.id, actor: identity, isPending: false })
        ])
      );
    });

    test("should find only the requested actors in the requested group", async () => {
      // Setup
      const { groupMemberStore, seed, group, orgId, newUser } = await arrange();
      const otherGroup = await seed.group({ orgId });
      const asked = Actor.user(await newUser());
      const notAsked = Actor.user(await newUser());
      await seed.groupMember({ groupId: group.id, userId: notAsked.id });
      await seed.groupMember({ groupId: otherGroup.id, userId: asked.id });

      // Action
      const found = await groupMemberStore.findMembers({ groupId: group.id, actors: [asked] });

      // Assert
      expect(found).toEqual([]);
    });

    test("should remove only the given actors from the given group and return them", async () => {
      // Setup
      const { groupMemberStore, seed, group, orgId, newUser, newIdentity } = await arrange();
      const otherGroup = await seed.group({ orgId });
      const leaving = Actor.user(await newUser());
      const staying = Actor.user(await newUser());
      const identity = Actor.identity(await newIdentity(orgId));
      await groupMemberStore.insert([
        GroupMember.create({ groupId: group.id, actor: leaving, isPending: true }),
        GroupMember.create({ groupId: group.id, actor: staying, isPending: false }),
        GroupMember.create({ groupId: group.id, actor: identity, isPending: false }),
        GroupMember.create({ groupId: otherGroup.id, actor: leaving, isPending: false })
      ]);

      // Action
      const removed = await groupMemberStore.removeMembers({ groupId: group.id, actors: [leaving, identity] });

      // Assert
      expect(byKey(removed)).toEqual(
        byKey([
          GroupMember.create({ groupId: group.id, actor: leaving, isPending: true }),
          GroupMember.create({ groupId: group.id, actor: identity, isPending: false })
        ])
      );
      expect(
        byKey(await groupMemberStore.findMembers({ groupId: group.id, actors: [leaving, staying, identity] }))
      ).toEqual(byKey([GroupMember.create({ groupId: group.id, actor: staying, isPending: false })]));
      expect(await groupMemberStore.findMembers({ groupId: otherGroup.id, actors: [leaving] })).toHaveLength(1);
    });

    test("should return nothing when removing an actor not in the group", async () => {
      // Setup
      const { groupMemberStore, group, newUser } = await arrange();

      // Action
      const removed = await groupMemberStore.removeMembers({
        groupId: group.id,
        actors: [Actor.user(await newUser())]
      });

      // Assert
      expect(removed).toEqual([]);
    });

    test("should list the group's own org and the orgs it is linked into", async () => {
      // Setup
      const { groupMemberStore, seed, group, orgId, newOrg } = await arrange();
      const linkedOrgId = await newOrg();
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: group.id } });
      await seed.membership({ scope: AccessScope.Organization, orgId: linkedOrgId, actor: { groupId: group.id } });

      // Action
      const orgIds = await groupMemberStore.findGroupOrgIds(group.id);

      // Assert
      expect([...orgIds].sort()).toEqual([orgId, linkedOrgId].sort());
    });

    test("should remove actors only from groups the orgs own, not from groups linked into them", async () => {
      // Setup
      const { groupMemberStore, seed, group, orgId, newOrg, newUser, newIdentity } = await arrange();
      const rootOrgId = await newOrg();
      const rootGroup = await seed.group({ orgId: rootOrgId });
      await seed.membership({ scope: AccessScope.Organization, orgId, actor: { groupId: rootGroup.id } });
      const user = Actor.user(await newUser());
      const identity = Actor.identity(await newIdentity(orgId));
      await seed.groupMember({ groupId: group.id, userId: user.id });
      await seed.groupMember({ groupId: group.id, identityId: identity.id });
      await seed.groupMember({ groupId: rootGroup.id, userId: user.id });

      // Action
      await groupMemberStore.removeFromGroupsOwnedByOrgs({
        orgIds: [orgId],
        userIds: [user.id],
        identityIds: [identity.id]
      });

      // Assert
      expect(await groupMemberStore.findMembers({ groupId: group.id, actors: [user, identity] })).toEqual([]);
      expect(await groupMemberStore.findMembers({ groupId: rootGroup.id, actors: [user] })).toHaveLength(1);
    });

    test("should list every user in the group, pending ones included, and no identities", async () => {
      // Setup
      const { groupMemberStore, seed, group, orgId, newUser, newIdentity } = await arrange();
      const otherGroup = await seed.group({ orgId });
      const [accepted, pending, elsewhere] = [await newUser(), await newUser(), await newUser()];
      await groupMemberStore.insert([
        GroupMember.create({ groupId: group.id, actor: Actor.user(accepted), isPending: false }),
        GroupMember.create({ groupId: group.id, actor: Actor.user(pending), isPending: true }),
        GroupMember.create({ groupId: group.id, actor: Actor.identity(await newIdentity(orgId)), isPending: false }),
        GroupMember.create({ groupId: otherGroup.id, actor: Actor.user(elsewhere), isPending: false })
      ]);

      // Action
      const userIds = await groupMemberStore.listUserIds(group.id);

      // Assert
      expect([...userIds].sort()).toEqual([accepted, pending].sort());
    });

    test("should list no users for a group without members", async () => {
      // Setup
      const { groupMemberStore, group } = await arrange();

      // Action
      const userIds = await groupMemberStore.listUserIds(group.id);

      // Assert
      expect(userIds).toEqual([]);
    });

    test("should list each group's users, pending ones included, with no key for a group without users", async () => {
      // Setup
      const { groupMemberStore, seed, group, orgId, newUser, newIdentity } = await arrange();
      const [otherGroup, emptyGroup, unaskedGroup] = [
        await seed.group({ orgId }),
        await seed.group({ orgId }),
        await seed.group({ orgId })
      ];
      const [accepted, pending, inBoth, unasked] = [await newUser(), await newUser(), await newUser(), await newUser()];
      await groupMemberStore.insert([
        GroupMember.create({ groupId: group.id, actor: Actor.user(accepted), isPending: false }),
        GroupMember.create({ groupId: group.id, actor: Actor.user(pending), isPending: true }),
        GroupMember.create({ groupId: group.id, actor: Actor.user(inBoth), isPending: false }),
        GroupMember.create({ groupId: otherGroup.id, actor: Actor.user(inBoth), isPending: false }),
        GroupMember.create({
          groupId: otherGroup.id,
          actor: Actor.identity(await newIdentity(orgId)),
          isPending: false
        }),
        GroupMember.create({ groupId: unaskedGroup.id, actor: Actor.user(unasked), isPending: false })
      ]);

      // Action
      const byGroup = await groupMemberStore.listUserIdsByGroupIds([group.id, otherGroup.id, emptyGroup.id, group.id]);

      // Assert
      expect(new Set(byGroup.keys())).toEqual(new Set([group.id, otherGroup.id]));
      expect([...(byGroup.get(group.id) ?? [])].sort()).toEqual([accepted, pending, inBoth].sort());
      expect(byGroup.get(otherGroup.id)).toEqual([inBoth]);
    });

    test("should find which of the asked groups the user is in, pending membership included", async () => {
      // Setup
      const { groupMemberStore, seed, group, orgId, newUser } = await arrange();
      const [pendingGroup, otherUsersGroup, unaskedGroup] = [
        await seed.group({ orgId }),
        await seed.group({ orgId }),
        await seed.group({ orgId })
      ];
      const [user, otherUser] = [await newUser(), await newUser()];
      await groupMemberStore.insert([
        GroupMember.create({ groupId: group.id, actor: Actor.user(user), isPending: false }),
        GroupMember.create({ groupId: pendingGroup.id, actor: Actor.user(user), isPending: true }),
        GroupMember.create({ groupId: otherUsersGroup.id, actor: Actor.user(otherUser), isPending: false }),
        GroupMember.create({ groupId: unaskedGroup.id, actor: Actor.user(user), isPending: false })
      ]);

      // Action
      const groupIds = await groupMemberStore.findGroupIdsOfUser({
        userId: user,
        groupIds: [group.id, pendingGroup.id, otherUsersGroup.id]
      });

      // Assert
      expect(groupIds).toEqual(new Set([group.id, pendingGroup.id]));
      expect(await groupMemberStore.findGroupIdsOfUser({ userId: user, groupIds: [] })).toEqual(new Set());
    });

    test("should list nothing for no groups", async () => {
      // Setup
      const { groupMemberStore, group, newUser } = await arrange();
      await groupMemberStore.insert([
        GroupMember.create({ groupId: group.id, actor: Actor.user(await newUser()), isPending: false })
      ]);

      // Action
      const byGroup = await groupMemberStore.listUserIdsByGroupIds([]);

      // Assert
      expect(byGroup.size).toBe(0);
    });
  });
};
