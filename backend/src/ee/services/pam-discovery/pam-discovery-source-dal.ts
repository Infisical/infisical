import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { ormify } from "@app/lib/knex";

import { pamProjectIdsInOrgTree } from "../pam/pam-resource-limit-fns";
import { PamDiscoverySchedule } from "./pam-discovery-enums";

export type TPamDiscoverySourceDALFactory = ReturnType<typeof pamDiscoverySourceDALFactory>;

export const pamDiscoverySourceDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.PamDiscoverySource);

  const findScheduled = async () =>
    db
      .replicaNode()(TableName.PamDiscoverySource)
      .whereIn("schedule", [PamDiscoverySchedule.Daily, PamDiscoverySchedule.Weekly]);

  const countInOrgTree = async (rootOrgId: string, tx?: Knex) => {
    const conn = tx || db;
    const [result] = (await conn(TableName.PamDiscoverySource)
      .whereIn("projectId", pamProjectIdsInOrgTree(conn, rootOrgId))
      .count("id as count")) as unknown as [{ count: string }];
    return Number(result.count);
  };

  return { ...orm, findScheduled, countInOrgTree };
};
