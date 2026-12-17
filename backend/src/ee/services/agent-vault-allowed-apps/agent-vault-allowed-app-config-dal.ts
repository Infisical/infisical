import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TAgentVaultAllowedAppConfigs } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

export type TAgentVaultAllowedAppConfigDALFactory = ReturnType<typeof agentVaultAllowedAppConfigDALFactory>;

export const agentVaultAllowedAppConfigDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.AgentVaultAllowedAppConfig);

  const findByProjectId = async (
    projectId: string,
    { tx, onPrimary = false }: { tx?: Knex; onPrimary?: boolean } = {}
  ): Promise<TAgentVaultAllowedAppConfigs | undefined> => {
    try {
      return await (tx || (onPrimary ? db : db.replicaNode()))(TableName.AgentVaultAllowedAppConfig)
        .where({ projectId })
        .first();
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault allowed apps" });
    }
  };

  return { ...orm, findByProjectId };
};
