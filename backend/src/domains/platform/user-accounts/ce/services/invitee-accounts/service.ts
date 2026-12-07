import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";

import { User } from "../../models/user";
import { TUserStores } from "../dependencies";

// The accounts an org invitation adds as members, created as invited placeholders for addresses nobody holds yet.
export type TInviteeAccountService = {
  // In one transaction: touches the accounts that never finished signing up, then finds or creates an account for
  // each new address. Returns the touched accounts first, in order.
  provisionInvitees(input: { unaccepted: User[]; emails: string[] }): Promise<User[]>;
  within(tx: TTransaction): TInviteeAccountTransaction;
};

// For a legacy caller that creates an org's invitees in its own transaction (super-admin org create).
export type TInviteeAccountTransaction = {
  // Each address's account, created as an invited placeholder when nobody holds it.
  findOrCreateInvitees(emails: string[]): Promise<User[]>;
};

export class InviteeAccountService implements TInviteeAccountService {
  constructor(private readonly transactionRunner: TTransactionRunner<TUserStores>) {}

  provisionInvitees({ unaccepted, emails }: { unaccepted: User[]; emails: string[] }): Promise<User[]> {
    return this.transactionRunner.run(async ({ stores }) => [
      ...(await this.touchUnaccepted(stores, unaccepted)),
      ...(await this.createInvitees(stores, emails))
    ]);
  }

  within(tx: TTransaction): TInviteeAccountTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      findOrCreateInvitees: (emails) => runner.run(({ stores }) => this.createInvitees(stores, emails))
    };
  }

  // In order, one statement per address: an invitation reuses the account that holds the address and touches it, so
  // the orphan sweep never deletes an account an invitation is about to add.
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

  // An account that never finished signing up is one the orphan sweep may delete, so the invitation touches it before
  // Organizations adds its membership. One the sweep deleted in the meantime is created again.
  // eslint-disable-next-line class-methods-use-this
  private async touchUnaccepted(stores: TUserStores, users: User[]): Promise<User[]> {
    const touched: User[] = [];
    for (const user of users) {
      // eslint-disable-next-line no-await-in-loop
      const current = await stores.userStore.findOrInsertInvited(User.invited(user.username));
      // eslint-disable-next-line no-await-in-loop
      if (current.id !== user.id) await stores.userStore.ensureKeyPlaceholder(current.id);
      touched.push(current);
    }
    return touched;
  }
}
