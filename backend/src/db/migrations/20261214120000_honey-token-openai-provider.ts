import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.HoneyToken, "lastCheckError"))) {
    await knex.schema.alterTable(TableName.HoneyToken, (t) => {
      t.string("lastCheckError", 512).nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.HoneyToken, "lastCheckError")) {
    await knex.schema.alterTable(TableName.HoneyToken, (t) => {
      t.dropColumn("lastCheckError");
    });
  }
}
