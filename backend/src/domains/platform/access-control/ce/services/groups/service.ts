import { TReadOptions } from "@app/domains/lib/data-access";

import { Group } from "../../models/group";
import {
  TGrantStore,
  TGroupMembershipFilter,
  TGroupMembershipScope,
  TGroupMembershipView,
  TMembershipStore
} from "../dependencies";

export type TGroupService = {
  findGroupsByIds(input: { ids: string[] }, options?: TReadOptions): Promise<Group[]>;
  // Callers authorize first.
  listGroupMemberships(
    scope: TGroupMembershipScope,
    filter: TGroupMembershipFilter
  ): Promise<{ memberships: TGroupMembershipView[]; totalCount: number }>;
  findGroupMembership(scope: TGroupMembershipScope, groupId: string): Promise<TGroupMembershipView | null>;
  // The groups the user is in that hold a membership in the org, its own or linked from its root.
  findUserGroupsInOrg(input: { orgId: string; userId: string }, options?: TReadOptions): Promise<Group[]>;
};

export class GroupService implements TGroupService {
  constructor(
    private readonly grantStore: TGrantStore,
    private readonly membershipStore: TMembershipStore
  ) {}

  findGroupsByIds({ ids }: { ids: string[] }, options?: TReadOptions) {
    return this.grantStore.findGroupsByIds(ids, options);
  }

  listGroupMemberships(scope: TGroupMembershipScope, filter: TGroupMembershipFilter) {
    return this.membershipStore.listGroupMemberships(scope, filter);
  }

  findGroupMembership(scope: TGroupMembershipScope, groupId: string) {
    return this.membershipStore.findGroupMembership(scope, groupId);
  }

  findUserGroupsInOrg(input: { orgId: string; userId: string }, options?: TReadOptions) {
    return this.membershipStore.findUserGroupsInOrg(input, options);
  }
}
