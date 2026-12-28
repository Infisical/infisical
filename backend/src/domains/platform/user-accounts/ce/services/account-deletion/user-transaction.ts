import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterTransaction } from "@app/domains/platform/events/ce/module";

import { User } from "../../models/user";
import { TUserStore, TUserStores } from "../dependencies";
import { UserDeletedEventV1 } from "../helpers/user-events";

// User row deletes on the caller's transaction, for the legacy orchestrators that still clean up rows other modules own
// (PAM sessions, alert recipients) in the same transaction.
export type TUserTransaction = {
  // The rows as they were, for the users that existed; their memberships and aliases cascade. Emits UserDeletedEventV1
  // for each, in the same transaction.
  deleteUsers(userIds: string[]): Promise<User[]>;
  // Deletes the other accounts holding the user's email and makes the email, lowercased, the user's username. Nothing
  // happens unless the user holds the email and another account does too. Returns the ids deleted.
  removeDuplicateAccounts(input: { userId: string; email: string }): Promise<string[]>;
};

export class UserTransaction implements TUserTransaction {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TUserStores>,
    private readonly events: TEventEmitterTransaction
  ) {}

  deleteUsers(userIds: string[]): Promise<User[]> {
    return this.transactionRunner.run(({ stores }) => this.deleteAndAnnounce(stores.userStore, userIds));
  }

  removeDuplicateAccounts({ userId, email }: { userId: string; email: string }): Promise<string[]> {
    return this.transactionRunner.run(async ({ stores }) => {
      const accounts = await stores.userStore.listByEmail(email);
      const mine = accounts.find((account) => account.id === userId);
      const duplicateIds = accounts.filter((account) => account.id !== userId).map((account) => account.id);
      if (!mine || !duplicateIds.length) return [];

      await this.deleteAndAnnounce(stores.userStore, duplicateIds);
      mine.takeEmailAsUsername();
      await stores.userStore.saveUsername(mine);
      return duplicateIds;
    });
  }

  private async deleteAndAnnounce(userStore: TUserStore, userIds: string[]): Promise<User[]> {
    const deleted = await userStore.deleteByIds(userIds);
    if (deleted.length) {
      await this.events.emit(deleted.map((user) => UserDeletedEventV1.build({ userId: user.id })));
    }
    return deleted;
  }
}
