import { TableName } from "@app/db/schemas";
import { toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TPamInstanceCounts, TPamInstanceCountStore } from "../services/dependencies";

export class PamInstanceCountStore implements TPamInstanceCountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async getInstanceCounts(options?: TReadOptions): Promise<TPamInstanceCounts> {
    try {
      const knex = this.connection.reader(options);

      const countResources = async () => {
        const row = await knex(TableName.PamResource).count().first();
        return toCount(row?.count);
      };

      const countAccounts = async () => {
        const row = await knex(TableName.PamAccount).count().first();
        return toCount(row?.count);
      };

      const countAccountsByType = async () => {
        const rows = (await knex(TableName.PamAccount)
          .join(
            TableName.PamAccountTemplate,
            `${TableName.PamAccount}.templateId`,
            `${TableName.PamAccountTemplate}.id`
          )
          .select({ type: `${TableName.PamAccountTemplate}.type` })
          .count("* as count")
          .groupBy(`${TableName.PamAccountTemplate}.type`)) as unknown as { type: string; count: string }[];
        return Object.fromEntries(rows.map((row) => [row.type, toCount(row.count)]));
      };

      const [pamResources, pamAccounts, pamAccountTypeBreakdown] = await Promise.all([
        countResources(),
        countAccounts(),
        countAccountsByType()
      ]);

      return { pamResources, pamAccounts, pamAccountTypeBreakdown };
    } catch (error) {
      throw new DatabaseError({ error, name: "Count PAM instance resources" });
    }
  }
}
