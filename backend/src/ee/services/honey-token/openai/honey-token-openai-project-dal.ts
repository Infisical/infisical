import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

export type THoneyTokenOpenAIProjectDALFactory = ReturnType<typeof honeyTokenOpenAIProjectDALFactory>;

export const honeyTokenOpenAIProjectDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.HoneyTokenOpenAIProject);

  // Reads the primary: a project is listed and used right after it is created, before a replica may have it.
  const findByConnectionId = async (connectionId: string, tx?: Knex) => {
    try {
      return await (tx || db)(TableName.HoneyTokenOpenAIProject).where({ connectionId }).orderBy("createdAt", "desc");
    } catch (error) {
      throw new DatabaseError({ error, name: "FindHoneyTokenOpenAIProjectsByConnectionId" });
    }
  };

  const findOneFromPrimary = async (filter: { connectionId: string; openaiProjectId: string }, tx?: Knex) => {
    try {
      return await (tx || db)(TableName.HoneyTokenOpenAIProject).where(filter).first();
    } catch (error) {
      throw new DatabaseError({ error, name: "FindHoneyTokenOpenAIProject" });
    }
  };

  return { ...orm, findByConnectionId, findOneFromPrimary };
};
