import { AccessScope, TMemberships } from "@app/db/schemas";
import { OrderByDirection } from "@app/lib/types";

import {
  GroupMembershipOrderBy,
  TGroupMembershipFilter,
  TGroupMembershipReadStore,
  TGroupMembershipRoleView,
  TGroupMembershipScope,
  TGroupMembershipView
} from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

const inGroupScope = (row: TMemberships, scope: TGroupMembershipScope) =>
  Boolean(row.actorGroupId) &&
  row.scopeOrgId === scope.orgId &&
  row.scope === scope.scope &&
  (scope.scope === AccessScope.Organization || row.scopeProjectId === scope.projectId);

const compare = (a: string, b: string) => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

// Reads the rows the in-memory grant store holds, with the Postgres store's filters and ordering.
export class InMemoryGroupMembershipReadStore implements TGroupMembershipReadStore {
  constructor(private readonly grantStore: InMemoryGrantStore) {}

  async findGroupMembership(scope: TGroupMembershipScope, groupId: string): Promise<TGroupMembershipView | null> {
    const row = [...this.grantStore.rows.memberships.values()].find(
      (membership) => inGroupScope(membership, scope) && membership.actorGroupId === groupId
    );
    const view = row ? this.toView(row) : null;
    return view?.roles.length ? view : null;
  }

  async listGroupMemberships(
    scope: TGroupMembershipScope,
    filter: TGroupMembershipFilter
  ): Promise<{ memberships: TGroupMembershipView[]; totalCount: number }> {
    const search = filter.search?.toLowerCase();
    const matching = [...this.grantStore.rows.memberships.values()]
      .filter((row) => inGroupScope(row, scope))
      .map((row) => this.toView(row))
      .filter((view) => view.roles.length > 0)
      .filter((view) => !search || view.group.name.toLowerCase().includes(search))
      .filter(
        (view) =>
          !filter.roles?.length ||
          view.roles.some(
            (role) => filter.roles?.includes(role.customRoleSlug ?? "") || filter.roles?.includes(role.role)
          )
      );

    const sortKey = (view: TGroupMembershipView) => {
      if (filter.orderBy === GroupMembershipOrderBy.Slug) return view.group.slug.toLowerCase();
      if (filter.orderBy === GroupMembershipOrderBy.Role) {
        return view.roles.map((role) => (role.customRoleSlug ?? role.role).toLowerCase()).sort()[0];
      }
      return view.group.name.toLowerCase();
    };
    const direction = filter.orderDirection === OrderByDirection.DESC ? -1 : 1;
    const ordered = matching.sort((a, b) => direction * compare(sortKey(a), sortKey(b)) || compare(a.id, b.id));
    const offset = filter.offset ?? 0;
    const page = filter.limit ? ordered.slice(offset, offset + filter.limit) : ordered.slice(offset);
    return { memberships: page, totalCount: matching.length };
  }

  private toView(row: TMemberships): TGroupMembershipView {
    const group = this.grantStore.rows.groups.get(row.actorGroupId as string);
    const roles: TGroupMembershipRoleView[] = [...this.grantStore.rows.membershipRoles.values()]
      .filter((role) => role.membershipId === row.id)
      .map((role) => {
        const customRole = role.customRoleId ? this.grantStore.rows.roles.get(role.customRoleId) : undefined;
        return {
          id: role.id,
          role: role.role,
          customRoleSlug: customRole?.slug ?? null,
          customRoleName: customRole?.name ?? null,
          isTemporary: Boolean(role.isTemporary),
          temporaryMode: role.temporaryMode ?? null,
          temporaryRange: role.temporaryRange ?? null,
          temporaryAccessStartTime: role.temporaryAccessStartTime ?? null,
          temporaryAccessEndTime: role.temporaryAccessEndTime ?? null,
          createdAt: role.createdAt,
          updatedAt: role.updatedAt
        };
      });
    return {
      id: row.id,
      groupId: row.actorGroupId as string,
      isActive: Boolean(row.isActive),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      group: {
        id: row.actorGroupId as string,
        name: group?.name ?? "",
        slug: group?.slug ?? "",
        ...(group?.orgId && { orgId: group.orgId })
      },
      roles
    };
  }
}
