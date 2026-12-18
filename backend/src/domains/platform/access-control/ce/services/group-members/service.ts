import { Actor, TGroupMemberKind } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { GroupMember } from "../../models/group-member";
import { TAccessControlStores, TGroupMemberStore } from "../dependencies";
import { GroupMembersTransaction, TGroupMembersTransaction } from "./group-members-transaction";

// Who is in a group. Writes join the caller's transaction only: a member add or removal is always part of a larger
// use case (a route that resolved the group and user, a SCIM replace, an IdP sync) that owns the transaction.
export type TGroupMemberService = {
  // Reads the replica unless options say otherwise, pending members included.
  findMembers(
    input: { groupId: string; actors: Actor<TGroupMemberKind>[] },
    options?: TReadOptions
  ): Promise<GroupMember[]>;
  // Every user of each group, pending ones included. A group with no users has no key. Reads the replica unless
  // options say otherwise.
  listUserIdsByGroupIds(groupIds: string[], options?: TReadOptions): Promise<Map<string, string[]>>;
  // Which of these groups the user is in, pending membership included. Reads the replica unless options say
  // otherwise.
  findGroupIdsOfUser(input: { userId: string; groupIds: string[] }, options?: TReadOptions): Promise<Set<string>>;
  within(tx: TTransaction): TGroupMembersTransaction;
};

export class GroupMemberService implements TGroupMemberService {
  constructor(
    private readonly groupMemberStore: TGroupMemberStore,
    private readonly transactionRunner: TTransactionRunner<TAccessControlStores>,
    private readonly eventEmitterService: TEventEmitterService
  ) {}

  findMembers(input: { groupId: string; actors: Actor<TGroupMemberKind>[] }, options?: TReadOptions) {
    return this.groupMemberStore.findMembers(input, options);
  }

  listUserIdsByGroupIds(groupIds: string[], options?: TReadOptions) {
    return this.groupMemberStore.listUserIdsByGroupIds(groupIds, options);
  }

  findGroupIdsOfUser(input: { userId: string; groupIds: string[] }, options?: TReadOptions) {
    return this.groupMemberStore.findGroupIdsOfUser(input, options);
  }

  within(tx: TTransaction): TGroupMembersTransaction {
    return new GroupMembersTransaction(this.transactionRunner.within(tx), this.eventEmitterService, tx);
  }
}
