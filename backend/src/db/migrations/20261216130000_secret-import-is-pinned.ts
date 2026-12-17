import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.SecretImport, "isPinned"))) {
    await knex.schema.alterTable(TableName.SecretImport, (t) => {
      t.boolean("isPinned").notNullable().defaultTo(false);
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.SecretImport, "isPinned")) {
    await knex.schema.alterTable(TableName.SecretImport, (t) => {
      t.dropColumn("isPinned");
    });
  }
}
