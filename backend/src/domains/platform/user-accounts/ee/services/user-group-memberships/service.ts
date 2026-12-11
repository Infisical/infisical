import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TGroupMemberService } from "@app/domains/platform/access-control/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";

import { User } from "../../../ce/models/user";
import { TUserGroupMembershipStores } from "../dependencies";
import {
  TUserGroupChange,
  TUserGroupMembershipChange,
  TUserGroupMembershipTransaction,
  UserGroupMembershipTransaction
} from "./user-group-membership-transaction";

// Who is in a user group. Access Control keeps the rows; this turns users into pending or accepted members. It checks
// no permission: Org Management's group member routes authorize first, and the identity provider syncs need none.
export type TUserGroupMembershipService = {
  // addUsers and removeUsers, each in a transaction of their own.
  addUsers(input: TUserGroupChange): Promise<User[]>;
  removeUsers(input: TUserGroupChange): Promise<User[]>;
  // The changes in the order given, in one transaction, so a refused change undoes the ones before it.
  applyUserGroupChanges(changes: TUserGroupMembershipChange[]): Promise<void>;
  // The root of a group's org, which a TUserGroupRef carries. Read it before opening the transaction a within(tx)
  // call joins: it reads the pool.
  resolveRootOrgId(orgId: string): Promise<string>;
  within(tx: TTransaction): TUserGroupMembershipTransaction;
};

export class UserGroupMembershipService implements TUserGroupMembershipService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TUserGroupMembershipStores>,
    private readonly groupMemberService: TGroupMemberService,
    private readonly usageMeteringService: TUsageMeteringService,
    private readonly organizationsService: TOrganizationsService
  ) {}

  addUsers(input: TUserGroupChange): Promise<User[]> {
    return this.transactionRunner.run(({ tx }) => this.within(tx).addUsers(input));
  }

  removeUsers(input: TUserGroupChange): Promise<User[]> {
    return this.transactionRunner.run(({ tx }) => this.within(tx).removeUsers(input));
  }

  applyUserGroupChanges(changes: TUserGroupMembershipChange[]): Promise<void> {
    return this.transactionRunner.run(async ({ tx }) => {
      const memberships = this.within(tx);
      for (const { action, ...change } of changes) {
        // One transaction runs one statement at a time, and the order given is the order applied.
        // eslint-disable-next-line no-await-in-loop
        await (action === "add" ? memberships.addUsers(change) : memberships.removeUsers(change));
      }
    });
  }

  resolveRootOrgId(orgId: string): Promise<string> {
    return this.organizationsService.resolveRootOrgId(orgId);
  }

  within(tx: TTransaction): TUserGroupMembershipTransaction {
    return new UserGroupMembershipTransaction(
      this.transactionRunner.within(tx),
      this.groupMemberService,
      this.usageMeteringService
    );
  }
}
