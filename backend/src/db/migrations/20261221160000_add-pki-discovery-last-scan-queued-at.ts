import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  const hasCol = await knex.schema.hasColumn(TableName.PkiDiscoveryConfig, "lastScanQueuedAt");
  if (!hasCol) {
    await knex.schema.alterTable(TableName.PkiDiscoveryConfig, (t) => {
      t.datetime("lastScanQueuedAt").nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const hasCol = await knex.schema.hasColumn(TableName.PkiDiscoveryConfig, "lastScanQueuedAt");
  if (hasCol) {
    await knex.schema.alterTable(TableName.PkiDiscoveryConfig, (t) => {
      t.dropColumn("lastScanQueuedAt");
    });
  }
}
