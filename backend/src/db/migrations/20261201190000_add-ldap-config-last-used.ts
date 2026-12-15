import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.LdapConfig, "lastUsed"))) {
    await knex.schema.alterTable(TableName.LdapConfig, (tb) => {
      tb.datetime("lastUsed");
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.LdapConfig, "lastUsed")) {
    await knex.schema.alterTable(TableName.LdapConfig, (tb) => {
      tb.dropColumn("lastUsed");
    });
  }
}
