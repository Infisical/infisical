import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  const hasCol = await knex.schema.hasColumn(TableName.PkiDiscoveryScanHistory, "installationsRemovedCount");
  if (!hasCol) {
    await knex.schema.alterTable(TableName.PkiDiscoveryScanHistory, (t) => {
      t.integer("installationsRemovedCount").notNullable().defaultTo(0);
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const hasCol = await knex.schema.hasColumn(TableName.PkiDiscoveryScanHistory, "installationsRemovedCount");
  if (hasCol) {
    await knex.schema.alterTable(TableName.PkiDiscoveryScanHistory, (t) => {
      t.dropColumn("installationsRemovedCount");
    });
  }
}
