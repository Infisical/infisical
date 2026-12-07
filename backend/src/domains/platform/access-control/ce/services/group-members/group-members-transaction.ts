import { AccessScope } from "@app/db/schemas";
import { Actor, TGroupMemberKind } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { GroupMember, TNewGroupMember } from "../../models/group-member";
import { TAccessControlStores } from "../dependencies";
import {
  buildGroupMembershipAddedEvents,
  buildGroupMembershipRemovedEvents,
  TOrgMembershipActor
} from "../helpers/membership-events";

// The group's own org and the root of its tree, which the org-access locks are keyed on.
export type TGroupRef = { id: string; orgId: string; rootOrgId: string };

export type TGroupMemberToAdd = Omit<TNewGroupMember, "groupId">;

// What a caller may do inside its own transaction (SCIM's group replace under its lock, an IdP group sync). No network,
// no cache. Cleanup after a removal and legacy keys after an add happen on the events, after commit.
export type TGroupMembersTransaction = {
  // Read in the transaction, pending members included.
  findMembers(input: { groupId: string; actors: Actor<TGroupMemberKind>[] }): Promise<GroupMember[]>;
  // Every user in the group, pending ones included, read in the transaction.
  listUserIds(groupId: string): Promise<string[]>;
  // Every user of each group, pending ones included, read in the transaction. A group with no users has no key.
  listUserIdsByGroupIds(groupIds: string[]): Promise<Map<string, string[]>>;
  // Takes the org-access locks, refuses an actor with no membership in the group's org, leaves out actors already in
  // the group, inserts the rest and emits the added event for those not pending. Returns the inserted members.
  addMembers(input: { group: TGroupRef; members: TGroupMemberToAdd[] }): Promise<GroupMember[]>;
  // Deletes the actors' rows, pending ones included, and emits the removed event for what it deleted. Returns it.
  removeMembers(input: { groupId: string; actors: Actor<TGroupMemberKind>[] }): Promise<GroupMember[]>;
};

const toEventActors = (members: GroupMember[]): TOrgMembershipActor[] =>
  members.map(({ actor }) => ({ actorType: actor.type, actorId: actor.id }));

export class GroupMembersTransaction implements TGroupMembersTransaction {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TAccessControlStores>,
    private readonly eventEmitterService: TEventEmitterService,
    private readonly tx: TTransaction
  ) {}

  findMembers(input: { groupId: string; actors: Actor<TGroupMemberKind>[] }) {
    return this.transactionRunner.run(({ stores }) => stores.groupMemberStore.findMembers(input));
  }

  listUserIds(groupId: string) {
    return this.transactionRunner.run(({ stores }) => stores.groupMemberStore.listUserIds(groupId));
  }

  listUserIdsByGroupIds(groupIds: string[]) {
    return this.transactionRunner.run(({ stores }) => stores.groupMemberStore.listUserIdsByGroupIds(groupIds));
  }

  addMembers({ group, members }: { group: TGroupRef; members: TGroupMemberToAdd[] }) {
    return this.transactionRunner.run(async ({ stores }) => {
      if (!members.length) return [];
      const actors = members.map(({ actor }) => actor);
      await stores.accessControlLocks.orgAccess({ rootOrgId: group.rootOrgId, actorIds: actors.map(({ id }) => id) });

      const orgMembers = await stores.membershipStore.findByActors(
        { scope: AccessScope.Organization, orgId: group.orgId },
        actors
      );
      const outsider = actors.find((actor) => !orgMembers.some((membership) => membership.actor.equals(actor)));
      if (outsider) {
        throw new PermissionDeniedError({
          message: `${outsider.label} with id ${outsider.id} is not part of the organization`
        });
      }

      const existing = await stores.groupMemberStore.findMembers({ groupId: group.id, actors });
      const seen = new Set(existing.map(({ actor }) => actor.key));
      const added = members.flatMap(({ actor, isPending }) => {
        if (seen.has(actor.key)) return [];
        seen.add(actor.key);
        return [GroupMember.create({ groupId: group.id, actor, isPending })];
      });
      if (!added.length) return [];

      await stores.groupMemberStore.insert(added);
      await this.eventEmitterService.within(this.tx).emit(
        buildGroupMembershipAddedEvents({
          groupId: group.id,
          orgId: group.orgId,
          actors: toEventActors(added.filter((member) => !member.isPending))
        })
      );
      return added;
    });
  }

  removeMembers({ groupId, actors }: { groupId: string; actors: Actor<TGroupMemberKind>[] }) {
    return this.transactionRunner.run(async ({ stores }) => {
      if (!actors.length) return [];
      const removed = await stores.groupMemberStore.removeMembers({ groupId, actors });
      if (!removed.length) return [];

      // Read after the delete, in the transaction: the group's org links are what the cleanup consumers recheck in.
      const orgIds = await stores.groupMemberStore.findGroupOrgIds(groupId);
      await this.eventEmitterService
        .within(this.tx)
        .emit(buildGroupMembershipRemovedEvents({ groupId, orgIds, actors: toEventActors(removed) }));
      return removed;
    });
  }
}
