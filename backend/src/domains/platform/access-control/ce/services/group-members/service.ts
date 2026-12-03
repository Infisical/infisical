import { Actor, TGroupMemberKind } from "@app/domains/lib/actor-context";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { GroupMember } from "../../models/group-member";
import { TAccessControlStores, TGroupMemberStore } from "../dependencies";
import { GroupMembersTransaction, TGroupMembersTransaction } from "./group-members-transaction";

// Who is in a group. Writes join the caller's transaction only: a member add or removal is always part of a larger
// use case (a route that resolved the group and user, a SCIM replace, an IdP sync) that owns the transaction.
export type TGroupMemberService = {
  // Reads the replica, pending members included.
  findMembers(input: { groupId: string; actors: Actor<TGroupMemberKind>[] }): Promise<GroupMember[]>;
  within(tx: TTransaction): TGroupMembersTransaction;
};

export class GroupMemberService implements TGroupMemberService {
  constructor(
    private readonly groupMemberStore: TGroupMemberStore,
    private readonly transactionRunner: TTransactionRunner<TAccessControlStores>,
    private readonly eventEmitterService: TEventEmitterService
  ) {}

  findMembers(input: { groupId: string; actors: Actor<TGroupMemberKind>[] }) {
    return this.groupMemberStore.findMembers(input);
  }

  within(tx: TTransaction): TGroupMembersTransaction {
    return new GroupMembersTransaction(this.transactionRunner.within(tx), this.eventEmitterService, tx);
  }
}
