import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  const hasColumn = await knex.schema.hasColumn(TableName.SecretChangeRequests, "autoApprovalAttempts");
  if (!hasColumn) {
    await knex.schema.alterTable(TableName.SecretChangeRequests, (table) => {
      table.integer("autoApprovalAttempts").notNullable().defaultTo(0);
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  const hasColumn = await knex.schema.hasColumn(TableName.SecretChangeRequests, "autoApprovalAttempts");
  if (hasColumn) {
    await knex.schema.alterTable(TableName.SecretChangeRequests, (table) => {
      table.dropColumn("autoApprovalAttempts");
    });
  }
}
