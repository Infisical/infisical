import { randomUUID } from "node:crypto";

import { AccessScope } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";

import { buildAccessControl } from "../../testing/build-access-control";
import { GROUP_MEMBERSHIP_REMOVED_EVENT, GroupMembershipAddedEvent } from "../helpers/membership-events";

const arrange = async () => {
  const built = buildAccessControl();
  const orgId = randomUUID();
  const group = await built.seed.group({ orgId });
  const groupRef = { id: group.id, orgId, rootOrgId: orgId };
  const orgMember = async (actor: { userId: string } | { identityId: string }) => {
    await built.seed.membership({ scope: AccessScope.Organization, orgId, actor });
  };
  const inTransaction = <T>(work: (tx: Parameters<typeof built.groupMemberService.within>[0]) => Promise<T>) =>
    built.transactionRunner.run(({ tx }) => work(tx));
  return { ...built, orgId, group, groupRef, orgMember, inTransaction };
};

describe("GroupMemberService.within.addMembers", () => {
  test("should add org members, pending ones included, and emit the added event for the accepted ones", async () => {
    // Setup
    const { groupMemberService, groupRef, orgMember, inTransaction, eventEmitterService, orgId } = await arrange();
    const accepted = Actor.user(randomUUID());
    const pending = Actor.user(randomUUID());
    const identity = Actor.identity(randomUUID());
    await orgMember({ userId: accepted.id });
    await orgMember({ userId: pending.id });
    await orgMember({ identityId: identity.id });

    // Action
    const added = await inTransaction((tx) =>
      groupMemberService.within(tx).addMembers({
        group: groupRef,
        members: [
          { actor: accepted, isPending: false },
          { actor: pending, isPending: true },
          { actor: identity, isPending: false }
        ]
      })
    );

    // Assert
    expect(added.map((member) => [member.actor.key, member.isPending])).toEqual([
      [accepted.key, false],
      [pending.key, true],
      [identity.key, false]
    ]);
    expect(eventEmitterService.emittedInTransaction.flatMap(({ events }) => events)).toEqual([
      expect.objectContaining({
        type: GroupMembershipAddedEvent.type,
        data: {
          groupId: groupRef.id,
          orgId,
          members: [
            { actorType: ActorType.USER, actorId: accepted.id },
            { actorType: ActorType.IDENTITY, actorId: identity.id }
          ]
        }
      })
    ]);
  });

  test("should take each actor's org-access lock", async () => {
    // Setup
    const { groupMemberService, groupRef, orgMember, inTransaction, takenLocks } = await arrange();
    const user = Actor.user(randomUUID());
    await orgMember({ userId: user.id });

    // Action
    await inTransaction((tx) =>
      groupMemberService.within(tx).addMembers({ group: groupRef, members: [{ actor: user, isPending: false }] })
    );

    // Assert
    expect(takenLocks()).toEqual([`org-access-reconcile:${user.id}`]);
  });

  test("should leave out actors already in the group and emit nothing when none is new", async () => {
    // Setup
    const { groupMemberService, groupRef, orgMember, inTransaction, eventEmitterService, seed } = await arrange();
    const user = Actor.user(randomUUID());
    await orgMember({ userId: user.id });
    await seed.groupMember({ groupId: groupRef.id, userId: user.id });

    // Action
    const added = await inTransaction((tx) =>
      groupMemberService.within(tx).addMembers({ group: groupRef, members: [{ actor: user, isPending: false }] })
    );

    // Assert
    expect(added).toEqual([]);
    expect(await groupMemberService.findMembers({ groupId: groupRef.id, actors: [user] })).toHaveLength(1);
    expect(eventEmitterService.emitted).toEqual([]);
  });

  test("should add an actor once when it is listed twice", async () => {
    // Setup
    const { groupMemberService, groupRef, orgMember, inTransaction } = await arrange();
    const user = Actor.user(randomUUID());
    await orgMember({ userId: user.id });

    // Action
    await inTransaction((tx) =>
      groupMemberService.within(tx).addMembers({
        group: groupRef,
        members: [
          { actor: user, isPending: false },
          { actor: Actor.user(user.id), isPending: false }
        ]
      })
    );

    // Assert
    expect(await groupMemberService.findMembers({ groupId: groupRef.id, actors: [user] })).toHaveLength(1);
  });

  test("should refuse an actor with no membership in the group's org and add nobody", async () => {
    // Setup
    const { groupMemberService, groupRef, orgMember, inTransaction, eventEmitterService } = await arrange();
    const member = Actor.user(randomUUID());
    const outsider = Actor.identity(randomUUID());
    await orgMember({ userId: member.id });

    // Action
    const result = inTransaction((tx) =>
      groupMemberService.within(tx).addMembers({
        group: groupRef,
        members: [
          { actor: member, isPending: false },
          { actor: outsider, isPending: false }
        ]
      })
    );

    // Assert
    await expect(result).rejects.toThrow(`Identity with id ${outsider.id} is not part of the organization`);
    expect(await groupMemberService.findMembers({ groupId: groupRef.id, actors: [member] })).toEqual([]);
    expect(eventEmitterService.emitted).toEqual([]);
  });

  test("should roll the add back with the caller's transaction", async () => {
    // Setup
    const { groupMemberService, groupRef, orgMember, inTransaction } = await arrange();
    const user = Actor.user(randomUUID());
    await orgMember({ userId: user.id });

    // Action
    const result = inTransaction(async (tx) => {
      await groupMemberService.within(tx).addMembers({ group: groupRef, members: [{ actor: user, isPending: false }] });
      throw new Error("caller failed");
    });

    // Assert
    await expect(result).rejects.toThrow("caller failed");
    expect(await groupMemberService.findMembers({ groupId: groupRef.id, actors: [user] })).toEqual([]);
  });
});

describe("GroupMemberService.within.removeMembers", () => {
  test("should remove members, pending ones included, and emit the removed event in every org the group reaches", async () => {
    // Setup
    const { groupMemberService, groupRef, inTransaction, eventEmitterService, seed, orgId } = await arrange();
    const linkedOrgId = randomUUID();
    await seed.membership({ scope: AccessScope.Organization, orgId: linkedOrgId, actor: { groupId: groupRef.id } });
    const user = Actor.user(randomUUID());
    const identity = Actor.identity(randomUUID());
    await seed.groupMember({ groupId: groupRef.id, userId: user.id });
    await seed.groupMember({ groupId: groupRef.id, identityId: identity.id });

    // Action
    const removed = await inTransaction((tx) =>
      groupMemberService.within(tx).removeMembers({ groupId: groupRef.id, actors: [user, identity] })
    );

    // Assert
    expect(removed.map((member) => member.actor.key)).toEqual([user.key, identity.key]);
    expect(await groupMemberService.findMembers({ groupId: groupRef.id, actors: [user, identity] })).toEqual([]);
    const [event] = eventEmitterService.emittedInTransaction.flatMap(({ events }) => events);
    expect(event.type).toBe(GROUP_MEMBERSHIP_REMOVED_EVENT);
    expect(event.data).toEqual({
      groupId: groupRef.id,
      orgIds: expect.arrayContaining([orgId, linkedOrgId]) as string[],
      members: [
        { actorType: ActorType.USER, actorId: user.id },
        { actorType: ActorType.IDENTITY, actorId: identity.id }
      ]
    });
  });

  test("should emit nothing when none of the actors is in the group", async () => {
    // Setup
    const { groupMemberService, groupRef, inTransaction, eventEmitterService } = await arrange();

    // Action
    const removed = await inTransaction((tx) =>
      groupMemberService.within(tx).removeMembers({ groupId: groupRef.id, actors: [Actor.user(randomUUID())] })
    );

    // Assert
    expect(removed).toEqual([]);
    expect(eventEmitterService.emitted).toEqual([]);
  });
});

describe("GroupMemberService.listUserIdsByGroupIds", () => {
  test("should list each group's users, pending ones included, and leave out a group without users", async () => {
    // Setup
    const { groupMemberService, seed, group, orgId } = await arrange();
    const [otherGroup, emptyGroup] = [await seed.group({ orgId }), await seed.group({ orgId })];
    const [accepted, pending, inBoth] = [randomUUID(), randomUUID(), randomUUID()];
    await seed.groupMember({ groupId: group.id, userId: accepted });
    await seed.groupMember({ groupId: group.id, userId: pending, isPending: true });
    await seed.groupMember({ groupId: group.id, userId: inBoth });
    await seed.groupMember({ groupId: otherGroup.id, userId: inBoth });
    await seed.groupMember({ groupId: otherGroup.id, identityId: randomUUID() });

    // Action
    const byGroup = await groupMemberService.listUserIdsByGroupIds([group.id, otherGroup.id, emptyGroup.id]);

    // Assert
    expect([...byGroup.keys()].sort()).toEqual([group.id, otherGroup.id].sort());
    expect([...(byGroup.get(group.id) ?? [])].sort()).toEqual([accepted, pending, inBoth].sort());
    expect(byGroup.get(otherGroup.id)).toEqual([inBoth]);
    expect(await groupMemberService.listUserIdsByGroupIds([])).toEqual(new Map());
  });

  test("should read a member added in the caller's transaction through within", async () => {
    // Setup
    const { groupMemberService, groupRef, orgMember, inTransaction } = await arrange();
    const user = Actor.user(randomUUID());
    await orgMember({ userId: user.id });

    // Action
    const byGroup = await inTransaction(async (tx) => {
      const members = groupMemberService.within(tx);
      await members.addMembers({ group: groupRef, members: [{ actor: user, isPending: true }] });
      return members.listUserIdsByGroupIds([groupRef.id]);
    });

    // Assert
    expect(byGroup).toEqual(new Map([[groupRef.id, [user.id]]]));
  });
});
