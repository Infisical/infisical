import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { InstanceFeature, TLicenseService } from "@app/domains/platform/license/ce/module";

import { User } from "../../models/user";
import { TUserStore, TUserStores } from "../dependencies";

// The instance's users as a server admin manages them. Callers check that the actor is a server admin.
export type TServerAdminService = {
  listUsers(input: {
    limit: number;
    offset: number;
    searchTerm: string;
    adminsOnly: boolean;
  }): Promise<{ users: User[]; total: number }>;
  // Needs the instance user management entitlement. A user that doesn't exist is left as it is.
  grantServerAdmin(userId: string): Promise<void>;
  // Refuses to remove the instance's only server admin.
  revokeServerAdmin(userId: string): Promise<User>;
  // For instance-wide alerts (an instance relay gone silent).
  listServerAdminEmails(): Promise<string[]>;
  // Whether an account already holds the address, as its username or as its email.
  isAddressTaken(input: { address: string; matchOn: "username" | "email" }): Promise<boolean>;
  within(tx: TTransaction): TServerAdminTransaction;
};

// For setting the instance up, which creates the first admin and its organization in one transaction.
export type TServerAdminTransaction = {
  // withKeyPlaceholder adds the empty key row that clients on the bootstrap path expect to find.
  createFirstAdmin(input: {
    email: string;
    firstName: string;
    lastName?: string | null;
    hashedPassword: string;
    withKeyPlaceholder: boolean;
  }): Promise<User>;
};

export class ServerAdminService implements TServerAdminService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly transactionRunner: TTransactionRunner<TUserStores>,
    private readonly licenseService: TLicenseService
  ) {}

  async isAddressTaken({ address, matchOn }: { address: string; matchOn: "username" | "email" }): Promise<boolean> {
    if (matchOn === "username") return Boolean(await this.userStore.findByUsername(address));
    return (await this.userStore.listByEmail(address)).length > 0;
  }

  within(tx: TTransaction): TServerAdminTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      createFirstAdmin: ({ withKeyPlaceholder, ...account }) =>
        runner.run(async ({ stores }) => {
          const admin = await stores.userStore.insert(User.firstAdmin(account));
          if (withKeyPlaceholder) await stores.userStore.ensureKeyPlaceholder(admin.id);
          return admin;
        })
    };
  }

  async listUsers(input: { limit: number; offset: number; searchTerm: string; adminsOnly: boolean }) {
    return this.userStore.listForServerAdmin(input);
  }

  listServerAdminEmails(): Promise<string[]> {
    return this.userStore.listServerAdminEmails();
  }

  async grantServerAdmin(userId: string): Promise<void> {
    if (!this.licenseService.getInstanceEntitlements().has(InstanceFeature.InstanceUserManagement)) {
      throw new RuleViolationError({
        message: "Failed to grant server admin access to user due to plan restriction. Upgrade to Infisical's Pro plan."
      });
    }
    const user = await this.userStore.findById(userId, { readFrom: ReadFrom.Primary });
    if (!user) return;
    user.grantServerAdmin();
    await this.userStore.saveServerAdmin(user);
  }

  // Reads the primary, so an admin granted a moment ago counts.
  async revokeServerAdmin(userId: string): Promise<User> {
    const user = await this.userStore.findById(userId, { readFrom: ReadFrom.Primary });
    if (!user) throw new EntityNotFoundError({ name: "User", message: "User not found" });

    if (user.isServerAdmin && (await this.userStore.countServerAdmins({ readFrom: ReadFrom.Primary })) === 1) {
      throw new RuleViolationError({
        message:
          "Cannot remove the only server admin on this instance. Add another server admin to remove status for this user."
      });
    }
    user.revokeServerAdmin();
    return this.userStore.saveServerAdmin(user);
  }
}
