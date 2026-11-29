import { AccessScope } from "@app/db/schemas";

import { TAdminCountScope, TMembershipQueryStore } from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

// Same rules as MembershipQueryStore; the contract suite runs both.
export class InMemoryMembershipQueryStore implements TMembershipQueryStore {
  constructor(private readonly grantStore: InMemoryGrantStore) {}

  async countLiveRoleHolders({
    scope,
    role,
    excludeMembershipIds = [],
    onlyMembershipIds
  }: {
    scope: TAdminCountScope;
    role: string;
    excludeMembershipIds?: string[];
    onlyMembershipIds?: string[];
  }): Promise<number> {
    const now = new Date();
    const { memberships, membershipRoles } = this.grantStore.rows;
    return [...memberships.values()].filter((membership) => {
      if (!membership.isActive) return false;
      if (excludeMembershipIds.includes(membership.id)) return false;
      if (onlyMembershipIds && !onlyMembershipIds.includes(membership.id)) return false;
      const inScope =
        scope.scope === "org"
          ? membership.scope === AccessScope.Organization &&
            membership.scopeOrgId === scope.orgId &&
            Boolean(membership.actorUserId)
          : membership.scope === AccessScope.Project && membership.scopeProjectId === scope.projectId;
      if (!inScope) return false;
      return [...membershipRoles.values()].some((assignment) => {
        if (assignment.membershipId !== membership.id || assignment.role !== role) return false;
        if (!assignment.isTemporary) return true;
        return (
          scope.scope === "project" &&
          Boolean(assignment.temporaryAccessEndTime && assignment.temporaryAccessEndTime > now)
        );
      });
    }).length;
  }

  async findActorsWithActiveOrgAccess({
    orgId,
    userIds,
    identityIds
  }: {
    orgId: string;
    userIds: string[];
    identityIds: string[];
  }): Promise<{ userIds: Set<string>; identityIds: Set<string> }> {
    const { memberships, userGroupMembers, identityGroupMembers } = this.grantStore.rows;
    const orgRows = [...memberships.values()].filter(
      (membership) => membership.scope === AccessScope.Organization && membership.scopeOrgId === orgId
    );
    const active = (ids: string[], column: "actorUserId" | "actorIdentityId", groupIdsOf: (id: string) => string[]) =>
      new Set(
        ids.filter((id) => {
          const direct = orgRows.find((row) => row[column] === id);
          if (direct) return direct.isActive;
          const groupIds = groupIdsOf(id);
          return orgRows.some((row) => row.isActive && row.actorGroupId && groupIds.includes(row.actorGroupId));
        })
      );
    return {
      userIds: active(userIds, "actorUserId", (id) =>
        [...userGroupMembers.values()].filter((member) => member.userId === id).map((member) => member.groupId)
      ),
      identityIds: active(identityIds, "actorIdentityId", (id) =>
        [...identityGroupMembers.values()].filter((member) => member.identityId === id).map((member) => member.groupId)
      )
    };
  }

  async findActorsWithOrgAccess({
    orgId,
    userIds,
    identityIds
  }: {
    orgId: string;
    userIds: string[];
    identityIds: string[];
  }): Promise<{ userIds: Set<string>; identityIds: Set<string> }> {
    const { memberships, userGroupMembers, identityGroupMembers } = this.grantStore.rows;
    const orgRows = [...memberships.values()].filter(
      (membership) => membership.scope === AccessScope.Organization && membership.scopeOrgId === orgId
    );
    const reaching = (ids: string[], column: "actorUserId" | "actorIdentityId", groupIdsOf: (id: string) => string[]) =>
      new Set(
        ids.filter((id) => {
          const groupIds = groupIdsOf(id);
          return orgRows.some((row) => row[column] === id || (row.actorGroupId && groupIds.includes(row.actorGroupId)));
        })
      );
    return {
      userIds: reaching(userIds, "actorUserId", (id) =>
        [...userGroupMembers.values()].filter((member) => member.userId === id).map((member) => member.groupId)
      ),
      identityIds: reaching(identityIds, "actorIdentityId", (id) =>
        [...identityGroupMembers.values()].filter((member) => member.identityId === id).map((member) => member.groupId)
      )
    };
  }
}
