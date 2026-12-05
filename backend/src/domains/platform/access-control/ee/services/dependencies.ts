import { TGroups } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { TMembershipStore, TOrgGroup, TOwnGroupsQuery } from "../../ce/services/dependencies";

// Doesn't write group member rows: SCIM, LDAP and the group member routes do.
export type TGroupStore = {
  // Both refuse a name or slug another group of the org uses.
  insert(group: { orgId: string; name: string; slug: string }): Promise<TGroups>;
  rename(groupId: string, changes: { name?: string; slug?: string }): Promise<TGroups>;
  findOrgGroup(input: { orgId: string; groupId: string }, options?: TReadOptions): Promise<TOrgGroup | null>;
  listOrgGroups(orgId: string, options?: TReadOptions): Promise<(TGroups & { role: string; roleId: string | null })[]>;
  // The groups the org owns, read from groups alone, so a root org's group linked into a sub-org is not one of the
  // sub-org's. Ordered by id so pages neither skip nor repeat. A limit of 0 means no limit, and an offset of 0 or less
  // starts at the first.
  listOwnedByOrg(
    query: TOwnGroupsQuery & { offset: number; limit: number },
    options?: TReadOptions
  ): Promise<TGroups[]>;
  countOwnedByOrg(query: TOwnGroupsQuery, options?: TReadOptions): Promise<number>;
  findOwnedByOrg(input: { orgId: string; groupId: string }, options?: TReadOptions): Promise<TGroups | null>;
  // The name is matched exactly, case included.
  findOwnedByOrgByName(input: { orgId: string; name: string }, options?: TReadOptions): Promise<TGroups | null>;
};

export type TGroupStores = {
  groupStore: TGroupStore;
  membershipStore: TMembershipStore;
  locks: TStoreLocks;
};
