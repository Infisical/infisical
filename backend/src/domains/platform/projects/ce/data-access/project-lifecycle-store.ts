import { TableName, TProjects } from "@app/db/schemas";
import { ReadFrom, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TSoftDeleteChanges } from "../models/project-deletion";
import { TDeletedProjectView, TProjectLifecycleStore } from "../services/dependencies";

type TDeletedProjectRow = {
  id: string;
  name: string;
  type: string;
  deleteAfter: Date;
  softDeletedAt: Date;
  deletedByUserId: string | null;
  deletedByIdentityId: string | null;
  deletedByUserEmail: string | null;
  deletedByUserUsername: string | null;
  deletedByUserFirstName: string | null;
  deletedByUserLastName: string | null;
  deletedByIdentityName: string | null;
};

const toDeletedBy = (row: TDeletedProjectRow): TDeletedProjectView["deletedBy"] => {
  if (row.deletedByUserId) {
    return {
      type: "user",
      id: row.deletedByUserId,
      email: row.deletedByUserEmail,
      username: row.deletedByUserUsername,
      firstName: row.deletedByUserFirstName,
      lastName: row.deletedByUserLastName
    };
  }
  if (row.deletedByIdentityId) {
    return { type: "identity", id: row.deletedByIdentityId, name: row.deletedByIdentityName ?? "" };
  }
  return null;
};

// A project's deletion state. Reads `users` and `identities` for who deleted it; see ../../AGENTS.md.
export class ProjectLifecycleStore implements TProjectLifecycleStore {
  constructor(private readonly connection: TStoreConnection) {}

  // Primary by default: the lifecycle re-reads right before it writes.
  async findIncludingDeleted(projectId: string, options: TReadOptions = { readFrom: ReadFrom.Primary }) {
    try {
      const row = (await this.connection.reader(options)(TableName.Project).where({ id: projectId }).first("*")) as
        | TProjects
        | undefined;
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find project including deleted" });
    }
  }

  async listDeleted(orgId: string, type?: string, options?: TReadOptions): Promise<TDeletedProjectView[]> {
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Project)
        .leftJoin(TableName.Users, `${TableName.Project}.deletedByActorId`, `${TableName.Users}.id`)
        .leftJoin(TableName.Identity, `${TableName.Project}.deletedByActorId`, `${TableName.Identity}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .where(`${TableName.Project}.deleteAfter`, ">", new Date())
        .whereNotNull(`${TableName.Project}.softDeletedAt`)
        .select(
          `${TableName.Project}.id`,
          `${TableName.Project}.name`,
          `${TableName.Project}.type`,
          `${TableName.Project}.deleteAfter`,
          `${TableName.Project}.softDeletedAt`,
          knex.ref("id").withSchema(TableName.Users).as("deletedByUserId"),
          knex.ref("id").withSchema(TableName.Identity).as("deletedByIdentityId"),
          knex.ref("email").withSchema(TableName.Users).as("deletedByUserEmail"),
          knex.ref("username").withSchema(TableName.Users).as("deletedByUserUsername"),
          knex.ref("firstName").withSchema(TableName.Users).as("deletedByUserFirstName"),
          knex.ref("lastName").withSchema(TableName.Users).as("deletedByUserLastName"),
          knex.ref("name").withSchema(TableName.Identity).as("deletedByIdentityName")
        )
        .orderBy(`${TableName.Project}.deleteAfter`, "asc");
      if (type) void query.where(`${TableName.Project}.type`, type);
      const rows = (await query) as TDeletedProjectRow[];
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        deleteAfter: row.deleteAfter,
        softDeletedAt: row.softDeletedAt,
        deletedBy: toDeletedBy(row)
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find deleted projects" });
    }
  }

  async softDelete(projectId: string, changes: TSoftDeleteChanges) {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Project)
        .where({ id: projectId })
        .whereNull("deleteAfter")
        .update(changes)
        .returning("*")) as TProjects[];
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Soft delete project" });
    }
  }

  async expire(projectId: string, { slug, now }: { slug: string; now: Date }) {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Project)
        .where({ id: projectId })
        .whereNotNull("deleteAfter")
        .update({ deleteAfter: now, slug })
        .returning("*")) as TProjects[];
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Expire soft-deleted project" });
    }
  }

  async restore(projectId: string, now: Date) {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Project)
        .where({ id: projectId })
        .whereNotNull("deleteAfter")
        .andWhere("deleteAfter", ">", now)
        .update({ deleteAfter: null, softDeletedAt: null, deletedByActorType: null, deletedByActorId: null })
        .returning("*")) as TProjects[];
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Restore project" });
    }
  }

  async deleteById(projectId: string) {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Project)
        .where({ id: projectId })
        .delete()
        .returning("*")) as TProjects[];
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete project" });
    }
  }
}
