import {
  TGrantStore,
  TGroup,
  TGroupMembershipFilter,
  TGroupMembershipScope,
  TGroupMembershipView,
  TMembershipStore
} from "../dependencies";

export type TGroupService = {
  findGroupsByIds(input: { ids: string[] }): Promise<TGroup[]>;
  // Groups' memberships in a scope, with each group's name and roles. Read-only: callers authorize first.
  listGroupMemberships(
    scope: TGroupMembershipScope,
    filter: TGroupMembershipFilter
  ): Promise<{ memberships: TGroupMembershipView[]; totalCount: number }>;
  findGroupMembership(scope: TGroupMembershipScope, groupId: string): Promise<TGroupMembershipView | null>;
};

export class GroupService implements TGroupService {
  constructor(
    private readonly grantStore: TGrantStore,
    private readonly membershipStore: TMembershipStore
  ) {}

  findGroupsByIds({ ids }: { ids: string[] }) {
    return this.grantStore.findGroupsByIds(ids);
  }

  listGroupMemberships(scope: TGroupMembershipScope, filter: TGroupMembershipFilter) {
    return this.membershipStore.listGroupMemberships(scope, filter);
  }

  findGroupMembership(scope: TGroupMembershipScope, groupId: string) {
    return this.membershipStore.findGroupMembership(scope, groupId);
  }
}
