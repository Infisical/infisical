import { Knex } from "knex";

import { ProjectType, TableName } from "@app/db/schemas";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { orgTreeIds } from "@app/lib/knex";
import { countOnPrimary, getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";

export type TCertManagerOrgCappedTable =
  | TableName.PkiApplication
  | TableName.PkiCertificateProfile
  | TableName.PkiCertificatePolicy
  | TableName.PkiSync
  | TableName.PkiSigners
  | TableName.PkiDiscoveryConfig;

export const certManagerProjectIdsInOrgTree = (conn: Knex, orgId: string) =>
  conn(TableName.Project)
    .where({ type: ProjectType.CertificateManager })
    .whereNull("deleteAfter")
    .whereIn("orgId", orgTreeIds(conn, orgId))
    .select("id");

export const countCertManagerRowsInOrgTree = async (
  conn: Knex,
  table: TCertManagerOrgCappedTable,
  orgId: string,
  excludeProjectId?: string
) => {
  const query = conn(table).whereIn("projectId", certManagerProjectIdsInOrgTree(conn, orgId));
  if (excludeProjectId) void query.whereNot("projectId", excludeProjectId);
  const [result] = (await query.count("id as count")) as unknown as [{ count: string }];
  return Number(result.count);
};

export const assertCertManagerOrgResourceLimit = async ({
  licenseService,
  dal,
  orgId,
  limit,
  table,
  describe
}: {
  licenseService: Pick<TLicenseService, "getPlan">;
  dal: Parameters<typeof countOnPrimary>[0];
  orgId: string;
  limit: ResourceLimit;
  table: TCertManagerOrgCappedTable;
  describe: (max: number) => string;
}) => {
  const resourceLimits = await getResourceLimits(licenseService, orgId);
  if (resourceLimits.max(limit) === null) return;
  resourceLimits.assertWithin({
    limit,
    used: await countOnPrimary(dal, (tx) => countCertManagerRowsInOrgTree(tx, table, orgId)),
    describe
  });
};
