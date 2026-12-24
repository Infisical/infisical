/* eslint-disable max-classes-per-file, class-methods-use-this */
import { TTransaction } from "@app/domains/lib/transactions";
import { TFederatedAccountService } from "@app/domains/platform/user-accounts/ce/module";

import {
  TSamlAssertionReplayCache,
  TUserGroupChange,
  TUserGroupMembershipChange,
  TUserGroupMemberships,
  TVerifiedEmailDomains
} from "../services/dependencies";

type TFederatedAccountPort = Pick<
  TFederatedAccountService,
  "findExternalAccount" | "resolveExternalAccount" | "signInWithExternalAccount"
>;

type TParams<K extends keyof TFederatedAccountPort> = Parameters<TFederatedAccountPort[K]>;

// Owns the domains a test lists for an org, and nothing else.
export class FakeVerifiedEmailDomains implements TVerifiedEmailDomains {
  domains = new Map<string, Set<string>>();

  own(orgId: string, ...domains: string[]) {
    this.domains.set(orgId, new Set(domains));
    return this;
  }

  hasVerifiedDomain = async (orgId: string) => Boolean(this.domains.get(orgId)?.size);

  isEmailDomainOwnedBy = async ({ email, orgId }: { email: string; orgId: string }) =>
    Boolean(this.domains.get(orgId)?.has(email.split("@")[1]?.toLowerCase()));

  findVerifiedDomainOrgId = async (domain: string) =>
    [...this.domains].find(([, owned]) => owned.has(domain))?.[0] ?? null;
}

// Stands in for the federated account port: the test sets what the lookup finds and what the resolution answers, and
// reads back what the sign-in handed it.
export class FakeFederatedAccountService implements TFederatedAccountService {
  account: Awaited<ReturnType<TFederatedAccountPort["findExternalAccount"]>> = {
    user: null,
    alias: null,
    isStale: false
  };

  resolution: Record<string, unknown> = {};

  signInFailure: Error | null = null;

  found: { ref: TParams<"findExternalAccount">[0]; email: string }[] = [];

  resolved: TParams<"resolveExternalAccount">[0][] = [];

  signedIn: TParams<"signInWithExternalAccount">[0][] = [];

  findExternalAccount: TFederatedAccountPort["findExternalAccount"] = async (ref, email) => {
    this.found.push({ ref, email });
    return this.account;
  };

  resolveExternalAccount: TFederatedAccountPort["resolveExternalAccount"] = async (input) => {
    this.resolved.push(input);
    return {
      user: { id: "user-1", username: input.email, email: input.email },
      alias: { id: "alias-1" },
      isNewUser: false,
      isStale: false,
      audits: [],
      ...this.resolution
    } as never;
  };

  signInWithExternalAccount: TFederatedAccountPort["signInWithExternalAccount"] = async (input) => {
    this.signedIn.push(input);
    if (this.signInFailure) throw this.signInFailure;
    return { user: input.account.user, alias: input.account.alias, audits: [] } as never;
  };

  findAlias: TFederatedAccountService["findAlias"] = async () => {
    throw new Error("findAlias is not faked");
  };

  findSignInMethods: TFederatedAccountService["findSignInMethods"] = async () => {
    throw new Error("findSignInMethods is not faked");
  };

  queryOrgMemberAccounts: TFederatedAccountService["queryOrgMemberAccounts"] = async () => {
    throw new Error("queryOrgMemberAccounts is not faked");
  };

  listLinkedAccounts: TFederatedAccountService["listLinkedAccounts"] = async () => {
    throw new Error("listLinkedAccounts is not faked");
  };

  within: TFederatedAccountService["within"] = () => {
    throw new Error("within is not faked");
  };
}

// Records each group change with the transaction it ran in. A call that opens its own transaction gets a new one.
export class FakeUserGroupMemberships implements TUserGroupMemberships {
  rootOrgId = "";

  added: { change: TUserGroupChange; tx: TTransaction }[] = [];

  removed: { change: TUserGroupChange; tx: TTransaction }[] = [];

  // The transactions the calls opened, in order.
  transactions: TTransaction[] = [];

  resolveRootOrgId = async () => this.rootOrgId;

  addUsers = async (change: TUserGroupChange) => this.within(this.openTransaction()).addUsers(change);

  removeUsers = async (change: TUserGroupChange) => this.within(this.openTransaction()).removeUsers(change);

  applyUserGroupChanges = async (changes: TUserGroupMembershipChange[]) => {
    const memberships = this.within(this.openTransaction());
    for (const { action, ...change } of changes) {
      // eslint-disable-next-line no-await-in-loop
      await (action === "add" ? memberships.addUsers(change) : memberships.removeUsers(change));
    }
  };

  within = (tx: TTransaction) => ({
    addUsers: async (change: TUserGroupChange) => {
      this.added.push({ change, tx });
      return change.userIds.map((id) => ({ id }));
    },
    removeUsers: async (change: TUserGroupChange) => {
      this.removed.push({ change, tx });
      return change.userIds.map((id) => ({ id }));
    }
  });

  private openTransaction(): TTransaction {
    const tx = { transaction: this.transactions.length + 1 } as unknown as TTransaction;
    this.transactions.push(tx);
    return tx;
  }
}

export class InMemorySamlAssertionReplayCache implements TSamlAssertionReplayCache {
  claims: { samlConfigId: string; assertionId: string; ttlSeconds: number }[] = [];

  claim: TSamlAssertionReplayCache["claim"] = async (input) => {
    const assertionIdHash = `hash-${input.assertionId}`;
    const claimed = !this.claims.some(
      (existing) => existing.samlConfigId === input.samlConfigId && existing.assertionId === input.assertionId
    );
    if (claimed) this.claims.push(input);
    return { claimed, assertionIdHash };
  };
}
