import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";

import { ActorRef } from "../../models/actor-ref";
import { TAccessControlStores, TOrgActors } from "../dependencies";
import {
  addMembers,
  changeMembership,
  lockAndFindActorsWithOrgAccess,
  removeMembers,
  revokeProjectAccessInOrgs,
  TAddMembersInput,
  TAddMembersResult,
  TChangeMembershipInput,
  TChangeMembershipResult,
  TRemoveMembersInput,
  TRemoveMembersResult,
  TRevokeProjectAccessInput
} from "./membership-writes";

export type TOrgAccessCheckInput = { orgId: string; rootOrgId: string; userIds: string[]; identityIds: string[] };

// What a scope owner may do inside its own transaction: write membership rows atomically with its own write (an org
// and its creator's membership, an org exit and the legacy cleanup it does in the same transaction). No network, no
// cache. Custom role slugs must already be resolved (customRoleIds), since resolving reads outside the transaction.
export type TMembershipsTransaction = {
  addMembers(input: TAddMembersInput): Promise<TAddMembersResult>;
  changeMembership(input: TChangeMembershipInput): Promise<TChangeMembershipResult>;
  removeMembers(input: TRemoveMembersInput): Promise<TRemoveMembersResult>;
  revokeProjectAccessInOrgs(input: TRevokeProjectAccessInput): Promise<TRemoveMembersResult>;
  removeFromOrgOwnedGroups(input: TOrgActors): Promise<void>;
  replaceAttributes(input: {
    orgId: string;
    actor: ActorRef;
    attributes: { key: string; value: string }[];
  }): Promise<void>;
  deleteAttributes(input: { orgId: string; actor: ActorRef }): Promise<void>;
  lockAndFindActorsWithOrgAccess(
    input: TOrgAccessCheckInput
  ): Promise<{ userIds: Set<string>; identityIds: Set<string> }>;
  // The same locks without the recheck, for a removal that takes the actors out whatever they reach.
  lockOrgAccess(input: { rootOrgId: string; actorIds: string[] }): Promise<void>;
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

  revokeProjectAccessInOrgs(input: TRevokeProjectAccessInput) {
    return this.transactionRunner.run(({ stores }) => revokeProjectAccessInOrgs(stores, input));
  }

  removeFromOrgOwnedGroups(input: TOrgActors) {
    return this.transactionRunner.run(({ stores }) => stores.groupMemberWriteStore.removeFromGroupsOwnedByOrgs(input));
  }

  replaceAttributes(input: { orgId: string; actor: ActorRef; attributes: { key: string; value: string }[] }) {
    return this.transactionRunner.run(({ stores }) => stores.identityAttributeWriteStore.replace(input));
  }

  deleteAttributes(input: { orgId: string; actor: ActorRef }) {
    return this.transactionRunner.run(({ stores }) => stores.identityAttributeWriteStore.deleteForActor(input));
  }

  lockOrgAccess(input: { rootOrgId: string; actorIds: string[] }) {
    return this.transactionRunner.run(({ stores }) => stores.accessControlLocks.orgAccess(input));
  }

  lockAndFindActorsWithOrgAccess(input: TOrgAccessCheckInput) {
    return this.transactionRunner.run(({ stores }) => lockAndFindActorsWithOrgAccess(stores, input));
  }
}
