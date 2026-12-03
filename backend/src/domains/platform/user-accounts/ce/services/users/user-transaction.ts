import { TTransactionRunner } from "@app/domains/lib/transactions";

import { User } from "../../models/user";
import { TUserStores } from "../dependencies";

// User row deletes on the caller's transaction, for the legacy orchestrators that still clean up rows other modules own
// (PAM sessions, alert recipients) in the same transaction.
export type TUserTransaction = {
  // The rows as they were, for the users that existed; their memberships and aliases cascade.
  deleteUsers(userIds: string[]): Promise<User[]>;
  // Deletes the other accounts holding the user's email and makes the email, lowercased, the user's username. Nothing
  // happens unless the user holds the email and another account does too. Returns the ids deleted.
  removeDuplicateAccounts(input: { userId: string; email: string }): Promise<string[]>;
};

export class UserTransaction implements TUserTransaction {
  constructor(private readonly transactionRunner: TTransactionRunner<TUserStores>) {}

  deleteUsers(userIds: string[]): Promise<User[]> {
    return this.transactionRunner.run(({ stores }) => stores.userStore.deleteByIds(userIds));
  }

  removeDuplicateAccounts({ userId, email }: { userId: string; email: string }): Promise<string[]> {
    return this.transactionRunner.run(async ({ stores }) => {
      const accounts = await stores.userStore.listByEmail(email);
      const mine = accounts.find((account) => account.id === userId);
      const duplicateIds = accounts.filter((account) => account.id !== userId).map((account) => account.id);
      if (!mine || !duplicateIds.length) return [];

      await stores.userStore.deleteByIds(duplicateIds);
      mine.takeEmailAsUsername();
      await stores.userStore.saveUsername(mine);
      return duplicateIds;
    });
  }
}
