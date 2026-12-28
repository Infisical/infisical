import { Knex } from "knex";

import { ProjectType, TableName } from "@app/db/schemas";

// A per-org cap covers the root org and its sub-orgs, or every sub-org would get its own copy of the limit.
export const pamProjectIdsInOrgTree = (conn: Knex, rootOrgId: string) =>
  conn(TableName.Project)
    .where({ type: ProjectType.PAM })
    .whereNull("deleteAfter")
    .whereIn("orgId", conn(TableName.Organization).where("id", rootOrgId).orWhere("rootOrgId", rootOrgId).select("id"))
    .select("id");

export const countPamRowsInOrgTree = async (
  conn: Knex,
  table: TableName.PamFolder | TableName.PamAccountTemplate | TableName.PamDiscoverySource,
  rootOrgId: string
) => {
  const [result] = (await conn(table)
    .whereIn("projectId", pamProjectIdsInOrgTree(conn, rootOrgId))
    .count("id as count")) as unknown as [{ count: string }];
  return Number(result.count);
};
