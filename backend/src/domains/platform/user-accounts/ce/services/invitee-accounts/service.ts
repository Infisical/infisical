import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";

import { User } from "../../models/user";
import { TUserStores } from "../dependencies";

// The accounts an org invitation adds as members, created as invited placeholders for addresses nobody holds yet.
export type TInviteeAccountService = {
  // In one transaction, each address's account, created as an invited placeholder when nobody holds it. In order.
  provisionInvitees(emails: string[]): Promise<User[]>;
  within(tx: TTransaction): TInviteeAccountTransaction;
};

// For a legacy caller that creates an org's invitees in its own transaction (the admin console's org create).
export type TInviteeAccountTransaction = {
  // Each address's account, created as an invited placeholder when nobody holds it.
  findOrCreateInvitees(emails: string[]): Promise<User[]>;
};

export class InviteeAccountService implements TInviteeAccountService {
  constructor(private readonly transactionRunner: TTransactionRunner<TUserStores>) {}

  provisionInvitees(emails: string[]): Promise<User[]> {
    return this.transactionRunner.run(({ stores }) => this.createInvitees(stores, emails));
  }

  within(tx: TTransaction): TInviteeAccountTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      findOrCreateInvitees: (emails) => runner.run(({ stores }) => this.createInvitees(stores, emails))
    };
  }

  // In order, one statement per address: an invitation reuses the account that holds the address.
  // eslint-disable-next-line class-methods-use-this
  private async createInvitees(stores: TUserStores, emails: string[]): Promise<User[]> {
    const users: User[] = [];
    for (const email of emails) {
      // eslint-disable-next-line no-await-in-loop
      const user = await stores.userStore.findOrInsertInvited(User.invited(email));
      // eslint-disable-next-line no-await-in-loop
      if (!user.isAccepted) await stores.userStore.ensureKeyPlaceholder(user.id);
      users.push(user);
    }
    return users;
  }
}
