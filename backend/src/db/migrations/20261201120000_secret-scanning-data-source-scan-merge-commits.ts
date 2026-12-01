import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  const hasColumn = await knex.schema.hasColumn(TableName.SecretScanningDataSource, "isScanMergeCommitsEnabled");
  if (!hasColumn) {
    await knex.schema.alterTable(TableName.SecretScanningDataSource, (t) => {
      t.boolean("isScanMergeCommitsEnabled").notNullable().defaultTo(true);
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const hasColumn = await knex.schema.hasColumn(TableName.SecretScanningDataSource, "isScanMergeCommitsEnabled");
  if (hasColumn) {
    // The analytics view selects this column, and Postgres won't drop a column a view uses. The next
    // regeneration recreates the view without it.
    await knex.raw(`DROP VIEW IF EXISTS analytics.??`, [TableName.SecretScanningDataSource]);
    await knex.schema.alterTable(TableName.SecretScanningDataSource, (t) => {
      t.dropColumn("isScanMergeCommitsEnabled");
    });
  }
}
