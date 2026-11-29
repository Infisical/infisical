import { TGroups } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { TMembershipStore, TOrgGroup } from "../../ce/services/dependencies";

// Writes and org-scoped reads of `groups`. Group member rows stay with their legacy writers (SCIM, LDAP, the group
// member routes) until User Accounts and Machine Identities move.
export type TGroupStore = {
  // Both refuse a name or slug another group of the org uses.
  insert(group: { orgId: string; name: string; slug: string }): Promise<TGroups>;
  rename(groupId: string, changes: { name?: string; slug?: string }): Promise<TGroups>;
  findOrgGroup(input: { orgId: string; groupId: string }, options?: TReadOptions): Promise<TOrgGroup | null>;
  listOrgGroups(orgId: string, options?: TReadOptions): Promise<(TGroups & { role: string; roleId: string | null })[]>;
};

export type TGroupStores = {
  groupStore: TGroupStore;
  membershipStore: TMembershipStore;
  locks: TStoreLocks;
};
