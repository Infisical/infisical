import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TProjectsInstanceCounts, TProjectsInstanceCountStore } from "../services/dependencies";

export class ProjectsInstanceCountStore implements TProjectsInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TProjectsInstanceCounts> {
    try {
      const knex = this.connection.reader(options);
      const [projectRow, typeRows, orgRows] = await Promise.all([
        knex(TableName.Project).count().first(),
        knex(TableName.Project).select("type").count("* as count").groupBy("type") as unknown as Promise<
          { type: string; count: string }[]
        >,
        knex(TableName.Project).select("orgId").count("* as count").groupBy("orgId") as unknown as Promise<
          { orgId: string; count: string }[]
        >
      ]);

      return {
        projects: toCount(projectRow?.count),
        projectTypeBreakdown: Object.fromEntries(typeRows.map((row) => [row.type, toCount(row.count)])),
        projectsByOrg: orgRows.map((row) => ({ orgId: row.orgId, projects: toCount(row.count) }))
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Count Projects instance totals" });
    }
  }
}
