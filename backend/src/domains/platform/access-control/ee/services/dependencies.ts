import { TGroups } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { TMembershipStore, TOrgGroup } from "../../ce/services/dependencies";

// Doesn't write group member rows: SCIM, LDAP and the group member routes do.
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
