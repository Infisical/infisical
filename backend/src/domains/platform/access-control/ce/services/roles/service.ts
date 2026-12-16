import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { Grant } from "../../models/grant";
import { Role, TRoleChanges } from "../../models/role";
import { TGrantStore, TRoleOwner, TRoleStore } from "../dependencies";

// Built-in slugs resolve to themselves (no role), custom slugs carry their role.
export type TResolvedRole = { slug: string; grant: Grant; role?: Role };

export type TResolveRolesInput = {
  owner: TRoleOwner;
  slugs: string[];
  // Any slug not in here is treated as a custom role slug.
  builtInSlugs: readonly string[];
  // Drop custom slugs with no role instead of throwing.
  ignoreUnresolvedRoles?: boolean;
};

// Checked with the number of custom roles the cap counts: the org tree's org roles, or the project's roles.
export type TRoleCountCap = {
  counting: { rootOrgId: string } | { projectId: string };
  assertWithin: (used: number) => void;
};

export type TCreateRoleInput = {
  owner: TRoleOwner;
  name: string;
  slug: string;
  description?: string | null;
  rules: unknown[];
  countCap?: TRoleCountCap;
};

export type TUpdateRoleInput = { owner: TRoleOwner; roleId: string; changes: TRoleChanges };

// The scope owner checks who may manage roles and what its plan allows. This only keeps the rules every role follows.
export type TRoleService = {
  // Keeps slug order. Throws on a custom slug with no role unless ignoreUnresolvedRoles is set.
  resolveRoles(input: TResolveRolesInput): Promise<TResolvedRole[]>;
  // Refuses a slug the owner already uses.
  createRole(input: TCreateRoleInput): Promise<Role>;
  updateRole(input: TUpdateRoleInput): Promise<Role>;
  // Refuses a role still assigned to a membership. Returns the role as it was.
  deleteRole(input: { owner: TRoleOwner; roleId: string }): Promise<Role>;
  listRoles(owner: TRoleOwner): Promise<Role[]>;
  listProjectRoles(projectIds: string[]): Promise<Role[]>;
  findRoleById(owner: TRoleOwner, roleId: string): Promise<Role | null>;
  findRoleBySlug(owner: TRoleOwner, slug: string): Promise<Role | null>;
  // By id alone: the caller checks the actor may read that project.
  findProjectRole(roleId: string): Promise<Role | null>;
};

const ownerLabel = (owner: TRoleOwner) =>
  "orgId" in owner ? `organization with ID '${owner.orgId}'` : `project with ID '${owner.projectId}'`;

const slugTaken = (slug: string) => new RuleViolationError({ message: `Role with ${slug} already exists` });

const roleNotFound = (roleId: string) => new EntityNotFoundError({ message: `Role with ${roleId} not found` });

export class RoleService implements TRoleService {
  constructor(
    private readonly grantStore: TGrantStore,
    private readonly roleStore: TRoleStore
  ) {}

  async resolveRoles({
    owner,
    slugs,
    builtInSlugs,
    ignoreUnresolvedRoles = false
  }: TResolveRolesInput): Promise<TResolvedRole[]> {
    const builtIn = new Set(builtInSlugs);
    const customSlugs = slugs.filter((slug) => !builtIn.has(slug));
    const customRoles = customSlugs.length ? await this.grantStore.findRolesBySlugs({ owner, slugs: customSlugs }) : [];
    const bySlug = new Map(customRoles.map((role) => [role.slug, role]));
    const missing = customSlugs.filter((slug) => !bySlug.has(slug));
    if (missing.length && !ignoreUnresolvedRoles) {
      throw new EntityNotFoundError({
        message: `Specified roles '${missing.join(",")}' was not found in the ${ownerLabel(owner)}`
      });
    }
    return slugs.flatMap((slug): TResolvedRole[] => {
      if (builtIn.has(slug)) return [{ slug, grant: Grant.restore({ slug }) }];
      const role = bySlug.get(slug);
      return role ? [{ slug, grant: role.toGrant(), role }] : [];
    });
  }

  async createRole({ owner, name, slug, description, rules, countCap }: TCreateRoleInput): Promise<Role> {
    if (countCap) {
      const { counting } = countCap;
      countCap.assertWithin(
        "rootOrgId" in counting
          ? await this.roleStore.countOrgRolesInOrgTree(counting.rootOrgId, { readFrom: ReadFrom.Primary })
          : await this.roleStore.countProjectRoles(counting.projectId, { readFrom: ReadFrom.Primary })
      );
    }
    if (await this.roleStore.findBySlug(owner, slug)) throw slugTaken(slug);
    return this.roleStore.insert(Role.create({ owner, name, slug, description, rules }));
  }

  async updateRole({ owner, roleId, changes }: TUpdateRoleInput): Promise<Role> {
    // From the primary: save writes back every field, so a lagging replica's copy would undo a change just made.
    const role = await this.roleStore.findById(owner, roleId, { readFrom: ReadFrom.Primary });
    if (!role) throw roleNotFound(roleId);
    if (changes.slug) {
      const holder = await this.roleStore.findBySlug(owner, changes.slug);
      if (holder && holder.id !== role.id) throw slugTaken(changes.slug);
    }
    role.change(changes);
    return this.roleStore.save(role);
  }

  async deleteRole({ owner, roleId }: { owner: TRoleOwner; roleId: string }): Promise<Role> {
    const role = await this.roleStore.findById(owner, roleId);
    if (!role) throw roleNotFound(roleId);
    const assignments = await this.roleStore.countAssignments(roleId);
    if (assignments > 0) {
      const plural = assignments > 1 ? "s" : "";
      throw new RuleViolationError({
        message: `Role is assigned to ${assignments} identity membership${plural}. Re-assign membership role${plural} to delete this role.`
      });
    }
    return this.roleStore.delete(role);
  }

  listRoles(owner: TRoleOwner): Promise<Role[]> {
    return this.roleStore.listByOwner(owner);
  }

  listProjectRoles(projectIds: string[]): Promise<Role[]> {
    return this.roleStore.listByProjects(projectIds);
  }

  findRoleById(owner: TRoleOwner, roleId: string): Promise<Role | null> {
    return this.roleStore.findById(owner, roleId);
  }

  findRoleBySlug(owner: TRoleOwner, slug: string): Promise<Role | null> {
    return this.roleStore.findBySlug(owner, slug);
  }

  findProjectRole(roleId: string): Promise<Role | null> {
    return this.roleStore.findProjectRole(roleId);
  }
}
