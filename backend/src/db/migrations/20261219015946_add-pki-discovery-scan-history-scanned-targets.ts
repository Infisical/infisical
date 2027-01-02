import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  const hasCol = await knex.schema.hasColumn(TableName.PkiDiscoveryScanHistory, "scannedTargets");
  if (!hasCol) {
    await knex.schema.alterTable(TableName.PkiDiscoveryScanHistory, (t) => {
      t.jsonb("scannedTargets").nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const hasCol = await knex.schema.hasColumn(TableName.PkiDiscoveryScanHistory, "scannedTargets");
  if (hasCol) {
    await knex.schema.alterTable(TableName.PkiDiscoveryScanHistory, (t) => {
      t.dropColumn("scannedTargets");
    });
  }
}
