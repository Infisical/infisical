import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { TAccessControlStores } from "../dependencies";
import {
  addMembers,
  changeMembership,
  removeMembers,
  TAddMembersInput,
  TAddMembersResult,
  TChangeMembershipInput,
  TRemoveMembersInput,
  TRemoveMembersResult
} from "./membership-writes";

// What a scope owner may do inside its own transaction: write membership rows atomically with its own write (an org
// and its creator's membership, an org exit and the legacy cleanup it does in the same transaction). No network, no
// cache. Custom role slugs must already be resolved (customRoleIds), since resolving reads outside the transaction.
export type TMembershipsTransaction = {
  addMembers(input: TAddMembersInput): Promise<TAddMembersResult>;
  changeMembership(input: TChangeMembershipInput): Promise<void>;
  removeMembers(input: TRemoveMembersInput): Promise<TRemoveMembersResult>;
};

export class MembershipsTransaction implements TMembershipsTransaction {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TAccessControlStores>,
    private readonly eventEmitterService: TEventEmitterService,
    private readonly tx: TTransaction
  ) {}

  addMembers(input: TAddMembersInput) {
    return this.transactionRunner.run(({ stores }) => addMembers(stores, input));
  }

  changeMembership(input: TChangeMembershipInput) {
    return this.transactionRunner.run(({ stores }) => changeMembership(stores, input));
  }

  removeMembers(input: TRemoveMembersInput) {
    return this.transactionRunner.run(({ stores }) =>
      removeMembers(stores, this.eventEmitterService.within(this.tx), input)
    );
  }
}
