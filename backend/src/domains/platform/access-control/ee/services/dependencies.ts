import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { Group } from "../../ce/models/group";
import { TMembershipStore, TOrgGroup, TOrgGroupRoleEntry, TOwnGroupsQuery } from "../../ce/services/dependencies";

// Doesn't write group member rows: SCIM, LDAP and the group member routes do.
export type TGroupStore = {
  // Both refuse a name or slug another group of the org uses, and return the group as stored.
  insert(group: Group): Promise<Group>;
  save(group: Group): Promise<Group>;
  // Locks the row, so a rename decided on it is not lost to a concurrent one.
  findByIdForUpdate(groupId: string): Promise<Group | null>;
  findOrgGroup(input: { orgId: string; groupId: string }, options?: TReadOptions): Promise<TOrgGroup | null>;
  listOrgGroups(orgId: string, options?: TReadOptions): Promise<TOrgGroupRoleEntry[]>;
  // The groups the org owns, read from groups alone, so a root org's group linked into a sub-org is not one of the
  // sub-org's. Ordered by id so pages neither skip nor repeat. A limit of 0 means no limit, and an offset of 0 or less
  // starts at the first.
  listOwnedByOrg(query: TOwnGroupsQuery & { offset: number; limit: number }, options?: TReadOptions): Promise<Group[]>;
  countOwnedByOrg(query: TOwnGroupsQuery, options?: TReadOptions): Promise<number>;
  // Groups owned by the root org and every sub-org under it.
  countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number>;
  findOwnedByOrg(input: { orgId: string; groupId: string }, options?: TReadOptions): Promise<Group | null>;
  // The name is matched exactly, case included.
  findOwnedByOrgByName(input: { orgId: string; name: string }, options?: TReadOptions): Promise<Group | null>;
};

export type TGroupStores = {
  groupStore: TGroupStore;
  membershipStore: TMembershipStore;
  locks: TStoreLocks;
};
