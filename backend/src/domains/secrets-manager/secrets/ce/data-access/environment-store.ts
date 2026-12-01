import { TableName } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import {
  TDeletedEnvironment,
  TEnvironmentDeletedBy,
  TEnvironmentStore,
  TLiveEnvironment
} from "../services/dependencies";

type TDeletedRow = {
  id: string;
  slug: string;
  name: string;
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

const toDeletedBy = (row: TDeletedRow): TEnvironmentDeletedBy => {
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

// Reads project_environments, and users and identities for who deleted one: declared exceptions, see ../../AGENTS.md.
export class EnvironmentStore implements TEnvironmentStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findLive(projectIds: string[], options?: TReadOptions): Promise<TLiveEnvironment[]> {
    if (!projectIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      return (await knex(TableName.Environment)
        .where(inList(knex, "projectId", projectIds, "text"))
        .whereNull("deleteAfter")
        .orderBy([
          { column: "projectId", order: "asc" },
          { column: "position", order: "asc" }
        ])
        .select("projectId", "id", "slug", "name")) as TLiveEnvironment[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find live environments" });
    }
  }

  async findDeleted(projectId: string, options?: TReadOptions): Promise<TDeletedEnvironment[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.Environment)
        .leftJoin(TableName.Users, `${TableName.Environment}.deletedByUserId`, `${TableName.Users}.id`)
        .leftJoin(TableName.Identity, `${TableName.Environment}.deletedByIdentityId`, `${TableName.Identity}.id`)
        .where(`${TableName.Environment}.projectId`, projectId)
        .whereNotNull(`${TableName.Environment}.deleteAfter`)
        .whereNotNull(`${TableName.Environment}.softDeletedAt`)
        .select(
          `${TableName.Environment}.id`,
          `${TableName.Environment}.slug`,
          `${TableName.Environment}.name`,
          `${TableName.Environment}.deleteAfter`,
          `${TableName.Environment}.softDeletedAt`,
          `${TableName.Environment}.deletedByUserId`,
          `${TableName.Environment}.deletedByIdentityId`,
          knex.ref("email").withSchema(TableName.Users).as("deletedByUserEmail"),
          knex.ref("username").withSchema(TableName.Users).as("deletedByUserUsername"),
          knex.ref("firstName").withSchema(TableName.Users).as("deletedByUserFirstName"),
          knex.ref("lastName").withSchema(TableName.Users).as("deletedByUserLastName"),
          knex.ref("name").withSchema(TableName.Identity).as("deletedByIdentityName")
        )
        .orderBy(`${TableName.Environment}.position`, "asc")) as TDeletedRow[];
      return rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        deleteAfter: row.deleteAfter,
        softDeletedAt: row.softDeletedAt,
        deletedBy: toDeletedBy(row)
      }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find deleted environments" });
    }
  }
}
