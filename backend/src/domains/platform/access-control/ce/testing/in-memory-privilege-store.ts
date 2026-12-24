import { AccessScope, RESOURCE_SCOPE, TAdditionalPrivileges } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";

import { TMembershipScope } from "../models/membership";
import { Privilege } from "../models/privilege";
import {
  TActorPrivilegeScope,
  TDeletedPrivileges,
  TOrgActors,
  TPrivilegeApprovalStatus,
  TPrivilegeHolderFilter,
  TPrivilegeStore
} from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

const ownedBy = (scope: TActorPrivilegeScope, row: TAdditionalPrivileges) =>
  row.projectId === scope.projectId &&
  (scope.actor.type === ActorType.IDENTITY ? row.actorIdentityId : row.actorUserId) === scope.actor.id;

export class InMemoryPrivilegeStore implements TPrivilegeStore {
  // Stands in for the approval tables. Keyed by privilege id.
  readonly approvals = new Map<string, TPrivilegeApprovalStatus>();

  private projectLookup: (() => { id: string; orgId: string }[]) | null = null;

  constructor(private readonly grantStore: InMemoryGrantStore) {}

  private get rows() {
    return this.grantStore.rows.privileges;
  }

  private static restored(row: TAdditionalPrivileges | undefined) {
    return row ? Privilege.restore(structuredClone(row)) : null;
  }

  async findById(id: string) {
    return InMemoryPrivilegeStore.restored(this.rows.get(id));
  }

  async findByNameInProject({ projectId, name }: { projectId: string; name: string }) {
    return InMemoryPrivilegeStore.restored(
      [...this.rows.values()].find((row) => row.projectId === projectId && row.name === name)
    );
  }

  async findForActor(
    input: TActorPrivilegeScope & ({ id: string } | { name: string }) & { includeFolderGrants?: boolean }
  ) {
    return InMemoryPrivilegeStore.restored(
      [...this.rows.values()].find(
        (row) =>
          ownedBy(input, row) &&
          (input.includeFolderGrants || !row.folderId) &&
          ("id" in input ? row.id === input.id : row.name === input.name)
      )
    );
  }

  async listForActor(scope: TActorPrivilegeScope) {
    return [...this.rows.values()]
      .filter((row) => ownedBy(scope, row) && !row.folderId)
      .map((row) => Privilege.restore(structuredClone(row)));
  }

  async countForActor(scope: TActorPrivilegeScope) {
    const now = new Date();
    return (await this.listForActor(scope)).filter(
      (privilege) =>
        !(privilege.isTemporary && privilege.temporaryAccessEndTime && privilege.temporaryAccessEndTime <= now)
    ).length;
  }

  async findUserIdsWithActivePrivilege({ projectId, userIds }: TPrivilegeHolderFilter) {
    const holders = await Promise.all(
      userIds.map(async (userId) => {
        const count = await this.countForActor({ projectId, actor: Actor.user(userId) });
        return count > 0 ? [userId] : [];
      })
    );
    return new Set(holders.flat());
  }

  async listForActorWithApprovalStatus(scope: TActorPrivilegeScope) {
    return (await this.listForActor(scope)).map((privilege) => ({
      privilege,
      approval: this.approvals.get(privilege.id) ?? {
        isLinkedToAccessApproval: false,
        accessApprovalRequestId: null,
        policyApproverUserIds: []
      }
    }));
  }

  async isLinkedToAccessApproval(id: string) {
    return Boolean(this.rows.has(id) && this.approvals.get(id)?.isLinkedToAccessApproval);
  }

  async insert(privilege: Privilege) {
    this.rows.set(privilege.id, structuredClone(privilege.toJSON()));
    return Privilege.restore(structuredClone(privilege.toJSON()));
  }

  async save(privilege: Privilege) {
    this.rows.set(privilege.id, { ...structuredClone(privilege.toJSON()), updatedAt: new Date() });
    return Privilege.restore(structuredClone(this.rows.get(privilege.id)!));
  }

  async deleteById(id: string) {
    const row = this.rows.get(id);
    if (!row) return null;
    this.rows.delete(id);
    return Privilege.restore(structuredClone(row));
  }

  async deleteForActorInScope({
    scope,
    actor
  }: {
    scope: TMembershipScope;
    actor: Actor;
  }): Promise<TDeletedPrivileges> {
    if (actor.isGroup || scope.scope === RESOURCE_SCOPE) return { count: 0, grantIds: [] };
    const deleted = [...this.rows.values()].filter((privilege) => {
      const owned =
        actor.type === ActorType.USER ? privilege.actorUserId === actor.id : privilege.actorIdentityId === actor.id;
      if (!owned) return false;
      if (scope.scope === AccessScope.Project) return privilege.projectId === scope.projectId;
      return privilege.orgId === scope.orgId && !privilege.projectId;
    });
    deleted.forEach((privilege) => {
      this.rows.delete(privilege.id);
    });
    return {
      count: deleted.length,
      grantIds: deleted.map((privilege) => privilege.grantId).filter((grantId): grantId is string => Boolean(grantId))
    };
  }

  async deleteForActorsInOrgs({
    orgIds,
    userIds,
    identityIds
  }: {
    orgIds: string[];
    userIds: string[];
    identityIds: string[];
  }): Promise<TDeletedPrivileges> {
    const orgProjectIds = new Set(
      this.projectRows()
        .filter((project) => orgIds.includes(project.orgId))
        .map((project) => project.id)
    );
    const deleted = [...this.rows.values()].filter(
      (privilege) =>
        Boolean(privilege.projectId && orgProjectIds.has(privilege.projectId)) &&
        ((privilege.actorUserId && userIds.includes(privilege.actorUserId)) ||
          (privilege.actorIdentityId && identityIds.includes(privilege.actorIdentityId)))
    );
    deleted.forEach((privilege) => {
      this.rows.delete(privilege.id);
    });
    return {
      count: deleted.length,
      grantIds: deleted.map((privilege) => privilege.grantId).filter((grantId): grantId is string => Boolean(grantId))
    };
  }

  async deleteUnreachableForActorsInOrgs({ orgIds, userIds, identityIds }: TOrgActors): Promise<TDeletedPrivileges> {
    const { memberships, userGroupMembers, identityGroupMembers } = this.grantStore.rows;
    const orgProjectIds = new Set(
      this.projectRows()
        .filter((project) => orgIds.includes(project.orgId))
        .map((project) => project.id)
    );
    const reaches = (projectId: string, { userId, identityId }: { userId?: string; identityId?: string }) => {
      const groupIds = new Set(
        userId
          ? [...userGroupMembers.values()].filter((row) => row.userId === userId).map((row) => row.groupId)
          : [...identityGroupMembers.values()].filter((row) => row.identityId === identityId).map((row) => row.groupId)
      );
      return [...memberships.values()].some(
        (row) =>
          row.scope === AccessScope.Project &&
          row.scopeProjectId === projectId &&
          ((userId && row.actorUserId === userId) ||
            (identityId && row.actorIdentityId === identityId) ||
            (row.actorGroupId && groupIds.has(row.actorGroupId)))
      );
    };
    const deleted = [...this.rows.values()].filter((privilege) => {
      if (!privilege.projectId || !orgProjectIds.has(privilege.projectId)) return false;
      if (privilege.actorUserId && userIds.includes(privilege.actorUserId)) {
        return !reaches(privilege.projectId, { userId: privilege.actorUserId });
      }
      if (privilege.actorIdentityId && identityIds.includes(privilege.actorIdentityId)) {
        return !reaches(privilege.projectId, { identityId: privilege.actorIdentityId });
      }
      return false;
    });
    deleted.forEach((privilege) => {
      this.rows.delete(privilege.id);
    });
    return {
      count: deleted.length,
      grantIds: deleted.map((privilege) => privilege.grantId).filter((grantId): grantId is string => Boolean(grantId))
    };
  }

  // Projects aren't stored here: tests hand them in (Postgres joins them).
  useProjects(rows: () => { id: string; orgId: string }[]): void {
    this.projectLookup = rows;
  }

  private projectRows(): { id: string; orgId: string }[] {
    return this.projectLookup?.() ?? [];
  }
}
