import { AccessScope, RESOURCE_SCOPE, TAdditionalPrivileges } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";

import { TMembershipScope } from "../models/membership";
import { Privilege } from "../models/privilege";
import { TActorPrivilegeScope, TOrgActors, TPrivilegeApprovalStatus, TPrivilegeStore } from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

const ownedBy = (scope: TActorPrivilegeScope, row: TAdditionalPrivileges) =>
  row.projectId === scope.projectId &&
  (scope.actor.type === ActorType.IDENTITY ? row.actorIdentityId : row.actorUserId) === scope.actor.id;

// PrivilegeStore over the in-memory grant rows, so privileges it writes show up in grants.
export class InMemoryPrivilegeStore implements TPrivilegeStore {
  // Secret access approval behind a privilege, standing in for the approval tables. Keyed by privilege id.
  readonly approvals = new Map<string, TPrivilegeApprovalStatus>();

  // Approval grants a delete revoked, standing in for approval_request_grants.
  readonly revokedGrantIds: string[] = [];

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
    if (row.grantId) this.revokedGrantIds.push(row.grantId);
    return Privilege.restore(structuredClone(row));
  }

  async deleteForActorInScope({ scope, actor }: { scope: TMembershipScope; actor: Actor }): Promise<number> {
    if (actor.isGroup || scope.scope === RESOURCE_SCOPE) return 0;
    const deleted = [...this.rows.values()].filter((privilege) => {
      const owned =
        actor.type === ActorType.USER ? privilege.actorUserId === actor.id : privilege.actorIdentityId === actor.id;
      if (!owned) return false;
      if (scope.scope === AccessScope.Project) return privilege.projectId === scope.projectId;
      return privilege.orgId === scope.orgId && !privilege.projectId;
    });
    deleted.forEach((privilege) => {
      this.rows.delete(privilege.id);
      if (privilege.grantId) this.revokedGrantIds.push(privilege.grantId);
    });
    return deleted.length;
  }

  async deleteForActorsInOrgs({
    orgIds,
    userIds,
    identityIds
  }: {
    orgIds: string[];
    userIds: string[];
    identityIds: string[];
  }): Promise<number> {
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
      if (privilege.grantId) this.revokedGrantIds.push(privilege.grantId);
    });
    return deleted.length;
  }

  async deleteUnreachableForActorsInOrgs({ orgIds, userIds, identityIds }: TOrgActors): Promise<number> {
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
      if (privilege.grantId) this.revokedGrantIds.push(privilege.grantId);
    });
    return deleted.length;
  }

  // Projects live in Projects Core's store; tests and builders hand them in, as Postgres joins them.
  useProjects(rows: () => { id: string; orgId: string }[]): void {
    this.projectLookup = rows;
  }

  private projectRows(): { id: string; orgId: string }[] {
    return this.projectLookup?.() ?? [];
  }
}
