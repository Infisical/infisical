import { TableName, TRoles } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { RuleViolationError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";

import { Role } from "../models/role";
import { TRoleOwner, TRoleStore } from "../services/dependencies";

const ownerFilter = (owner: TRoleOwner) => ("orgId" in owner ? { orgId: owner.orgId } : { projectId: owner.projectId });

const pgCode = (error: unknown) => (error as { code?: string } | undefined)?.code;

// JSON text, or the driver sends a JS array as a Postgres array literal.
const asJsonb = (permissions: unknown) => JSON.stringify(permissions ?? []);

// The slug index (role_name_org_id_unique / role_name_project_id_unique) settles two writers taking one slug.
const slugTaken = (slug: string) => new RuleViolationError({ message: `Role with ${slug} already exists` });

// The grant hot path reads roles through GrantStore, not here.
export class RoleStore implements TRoleStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(owner: TRoleOwner, id: string, options?: TReadOptions): Promise<Role | null> {
    try {
      const row = await this.connection
        .reader(options)<TRoles>(TableName.Role)
        .where({ id, ...ownerFilter(owner) })
        .first();
      return row ? Role.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindRoleById" });
    }
  }

  async findProjectRole(id: string, options?: TReadOptions): Promise<Role | null> {
    try {
      const row = await this.connection
        .reader(options)<TRoles>(TableName.Role)
        .where({ id })
        .whereNotNull("projectId")
        .first();
      return row ? Role.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindProjectRole" });
    }
  }

  async findBySlug(owner: TRoleOwner, slug: string, options?: TReadOptions): Promise<Role | null> {
    try {
      const row = await this.connection
        .reader(options)<TRoles>(TableName.Role)
        .where({ slug, ...ownerFilter(owner) })
        .first();
      return row ? Role.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindRoleBySlug" });
    }
  }

  async listByOwner(owner: TRoleOwner, options?: TReadOptions): Promise<Role[]> {
    try {
      const rows = await this.connection
        .reader(options)<TRoles>(TableName.Role)
        .where(ownerFilter(owner))
        .orderBy(`${TableName.Role}.slug`, "asc");
      return rows.map((row) => Role.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListRoles" });
    }
  }

  async listByProjects(projectIds: string[], options?: TReadOptions): Promise<Role[]> {
    if (!projectIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = await knex<TRoles>(TableName.Role)
        .where(inList(knex, `${TableName.Role}.projectId`, projectIds, "text"))
        .orderBy(`${TableName.Role}.slug`, "asc");
      return rows.map((row) => Role.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "ListProjectRoles" });
    }
  }

  async countAssignments(roleId: string, options?: TReadOptions): Promise<number> {
    try {
      const result = await this.connection
        .reader(options)(TableName.MembershipRole)
        .where({ customRoleId: roleId })
        .count({ count: "*" })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountRoleAssignments" });
    }
  }

  async countOrgRolesInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number> {
    try {
      const reader = this.connection.reader(options);
      const result = await reader(TableName.Role)
        .whereIn(
          "orgId",
          reader(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id")
        )
        .count({ count: "*" })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountOrgRolesInOrgTree" });
    }
  }

  async countProjectRoles(projectId: string, options?: TReadOptions): Promise<number> {
    try {
      const result = await this.connection
        .reader(options)(TableName.Role)
        .where({ projectId })
        .count({ count: "*" })
        .first();
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "CountProjectRoles" });
    }
  }

  async insert(role: Role): Promise<Role> {
    try {
      const record = role.toJSON();
      const [row] = await this.connection
        .writer()<TRoles>(TableName.Role)
        .insert({ ...record, permissions: asJsonb(record.permissions) })
        .returning("*");
      return Role.restore(row);
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.UniqueViolation) throw slugTaken(role.slug);
      throw new DatabaseError({ error, name: "CreateRole" });
    }
  }

  async save(role: Role): Promise<Role> {
    const { id, name, slug, description, permissions } = role.toJSON();
    try {
      const [row] = await this.connection
        .writer()<TRoles>(TableName.Role)
        .where({ id })
        .update({ name, slug, description, permissions: asJsonb(permissions) } as Partial<TRoles>)
        .returning("*");
      return Role.restore(row);
    } catch (error) {
      if (pgCode(error) === DatabaseErrorCode.UniqueViolation) throw slugTaken(slug);
      throw new DatabaseError({ error, name: "UpdateRole" });
    }
  }

  async delete(role: Role): Promise<Role> {
    try {
      const [row] = await this.connection
        .writer()<TRoles>(TableName.Role)
        .where({ id: role.id })
        .delete()
        .returning("*");
      return Role.restore(row);
    } catch (error) {
      // An assignment or external group mapping added after the caller counted: the foreign key refuses the delete.
      if (pgCode(error) === DatabaseErrorCode.ForeignKeyViolation) {
        throw new RuleViolationError({
          message:
            "Role is in use. Re-assign every membership and external group mapping that uses it, then delete this role."
        });
      }
      throw new DatabaseError({ error, name: "DeleteRole" });
    }
  }
}
