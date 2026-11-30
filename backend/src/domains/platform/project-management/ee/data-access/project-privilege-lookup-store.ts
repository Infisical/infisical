import { TableName, TIdentities, TProjects, TUsers } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TPrivilegeProject, TProjectPrivilegeLookupStore } from "../services/dependencies";

const toProject = (row: Pick<TProjects, "id" | "orgId" | "name" | "isLegacyAdditionalPrivilegesEnabled">) => ({
  id: row.id,
  orgId: row.orgId,
  name: row.name,
  allowsAdditionalPrivileges: Boolean(row.isLegacyAdditionalPrivilegesEnabled)
});

const PROJECT_COLUMNS = ["id", "orgId", "name", "isLegacyAdditionalPrivilegesEnabled"] as const;

// Declared exception: users and identities belong to User Accounts and Machine Identities; read here until they
// expose them.
export class ProjectPrivilegeLookupStore implements TProjectPrivilegeLookupStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findProject(projectId: string, options?: TReadOptions): Promise<TPrivilegeProject | null> {
    try {
      const row = await this.connection
        .reader(options)<TProjects>(TableName.Project)
        .where({ id: projectId })
        .whereNull("deleteAfter")
        .first(...PROJECT_COLUMNS);
      return row ? toProject(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPrivilegeProject" });
    }
  }

  // A project scheduled for deletion is hidden, as on every legacy project read.
  async findProjectBySlug(
    { orgId, slug }: { orgId: string; slug: string },
    options?: TReadOptions
  ): Promise<TPrivilegeProject | null> {
    try {
      const row = await this.connection
        .reader(options)<TProjects>(TableName.Project)
        .where({ orgId, slug })
        .whereNull("deleteAfter")
        .first(...PROJECT_COLUMNS);
      return row ? toProject(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPrivilegeProjectBySlug" });
    }
  }

  async findUser(userId: string, options?: TReadOptions) {
    try {
      const row = await this.connection
        .reader(options)<TUsers>(TableName.Users)
        .where({ id: userId })
        .first("username", "email", "firstName", "lastName", "superAdmin");
      return row
        ? {
            username: row.username,
            email: row.email ?? null,
            firstName: row.firstName ?? null,
            lastName: row.lastName ?? null,
            superAdmin: Boolean(row.superAdmin)
          }
        : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPrivilegeUser" });
    }
  }

  async findIdentity(identityId: string, options?: TReadOptions) {
    try {
      const row = await this.connection
        .reader(options)<TIdentities>(TableName.Identity)
        .where({ id: identityId })
        .first("name");
      return row ? { name: row.name } : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPrivilegeIdentity" });
    }
  }
}
