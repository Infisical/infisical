import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  const hasCol = await knex.schema.hasColumn(TableName.PkiSync, "destinationState");
  if (!hasCol) {
    await knex.schema.alterTable(TableName.PkiSync, (t) => {
      t.jsonb("destinationState").nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const hasCol = await knex.schema.hasColumn(TableName.PkiSync, "destinationState");
  if (hasCol) {
    await knex.schema.alterTable(TableName.PkiSync, (t) => {
      t.dropColumn("destinationState");
    });
  }
}
