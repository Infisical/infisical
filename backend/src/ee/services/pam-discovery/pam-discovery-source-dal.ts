import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { ormify } from "@app/lib/knex";

import { countPamRowsInOrgTree } from "../pam/pam-resource-limit-fns";
import { PamDiscoverySchedule } from "./pam-discovery-enums";

export type TPamDiscoverySourceDALFactory = ReturnType<typeof pamDiscoverySourceDALFactory>;

export const pamDiscoverySourceDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.PamDiscoverySource);

  const findScheduled = async () =>
    db
      .replicaNode()(TableName.PamDiscoverySource)
      .whereIn("schedule", [PamDiscoverySchedule.Daily, PamDiscoverySchedule.Weekly]);

  const countInOrgTree = (rootOrgId: string, tx?: Knex) =>
    countPamRowsInOrgTree(tx || db, TableName.PamDiscoverySource, rootOrgId);

  return { ...orm, findScheduled, countInOrgTree };
};
