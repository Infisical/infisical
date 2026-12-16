import { RuleViolationError } from "@app/domains/lib/errors";

import { Role } from "../models/role";
import { TRoleOwner, TRoleStore } from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

const ownedBy = (owner: TRoleOwner, row: { orgId?: string | null; projectId?: string | null }) =>
  "orgId" in owner ? row.orgId === owner.orgId : row.projectId === owner.projectId;

export class InMemoryRoleStore implements TRoleStore {
  constructor(private readonly grantStore: InMemoryGrantStore) {}

  private get rows() {
    return this.grantStore.rows.roles;
  }

  private owned(owner: TRoleOwner) {
    return [...this.rows.values()]
      .filter((row) => ownedBy(owner, row))
      .map((row) => Role.restore(structuredClone(row)));
  }

  async findById(owner: TRoleOwner, id: string) {
    return this.owned(owner).find((role) => role.id === id) ?? null;
  }

  async findProjectRole(id: string) {
    const row = this.rows.get(id);
    return row?.projectId ? Role.restore(structuredClone(row)) : null;
  }

  async findBySlug(owner: TRoleOwner, slug: string) {
    return this.owned(owner).find((role) => role.slug === slug) ?? null;
  }

  async listByOwner(owner: TRoleOwner) {
    return this.owned(owner).sort((a, b) => a.slug.localeCompare(b.slug));
  }

  async listByProjects(projectIds: string[]) {
    const ids = new Set(projectIds);
    return [...this.rows.values()]
      .filter((row) => row.projectId && ids.has(row.projectId))
      .map((row) => Role.restore(structuredClone(row)))
      .sort((a, b) => a.slug.localeCompare(b.slug));
  }

  // Sub-org id to its root org id, for counting roles in an org tree.
  readonly rootOrgIds = new Map<string, string>();

  async countOrgRolesInOrgTree(rootOrgId: string) {
    return [...this.rows.values()].filter(
      (row) => row.orgId && (this.rootOrgIds.get(row.orgId) ?? row.orgId) === rootOrgId
    ).length;
  }

  async countProjectRoles(projectId: string) {
    return [...this.rows.values()].filter((row) => row.projectId === projectId).length;
  }

  async countAssignments(roleId: string) {
    return [...this.grantStore.rows.membershipRoles.values()].filter((row) => row.customRoleId === roleId).length;
  }

  async insert(role: Role) {
    this.assertSlugFree(role);
    this.rows.set(role.id, structuredClone(role.toJSON()));
    return Role.restore(structuredClone(role.toJSON()));
  }

  async save(role: Role) {
    this.assertSlugFree(role);
    this.rows.set(role.id, { ...structuredClone(role.toJSON()), updatedAt: new Date() });
    return Role.restore(structuredClone(this.rows.get(role.id)!));
  }

  async delete(role: Role) {
    if ([...this.grantStore.rows.membershipRoles.values()].some((row) => row.customRoleId === role.id)) {
      throw new RuleViolationError({
        message:
          "Role is in use. Re-assign every membership and external group mapping that uses it, then delete this role."
      });
    }
    const row = this.rows.get(role.id)!;
    this.rows.delete(role.id);
    return Role.restore(structuredClone(row));
  }

  private assertSlugFree(role: Role) {
    const { orgId, projectId } = role.toJSON();
    const owner: TRoleOwner = orgId ? { orgId } : { projectId: projectId as string };
    if (this.owned(owner).some((other) => other.slug === role.slug && other.id !== role.id)) {
      throw new RuleViolationError({ message: `Role with ${role.slug} already exists` });
    }
  }
}
