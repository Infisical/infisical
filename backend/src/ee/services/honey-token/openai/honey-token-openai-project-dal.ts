import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

export type THoneyTokenOpenAIProjectDALFactory = ReturnType<typeof honeyTokenOpenAIProjectDALFactory>;

export const honeyTokenOpenAIProjectDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.HoneyTokenOpenAIProject);

  const findByConnectionId = async (connectionId: string, tx?: Knex) => {
    try {
      return await (tx || db.replicaNode())(TableName.HoneyTokenOpenAIProject)
        .where({ connectionId })
        .orderBy("createdAt", "desc");
    } catch (error) {
      throw new DatabaseError({ error, name: "FindHoneyTokenOpenAIProjectsByConnectionId" });
    }
  };

  return { ...orm, findByConnectionId };
};
