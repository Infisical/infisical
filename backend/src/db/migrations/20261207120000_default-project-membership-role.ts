import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TableName.Project)) {
    const hasDefaultRoleCol = await knex.schema.hasColumn(TableName.Project, "defaultMembershipRole");

    if (!hasDefaultRoleCol) {
      await knex.schema.alterTable(TableName.Project, (tb) => {
        tb.string("defaultMembershipRole").notNullable().defaultTo("member");
      });
    }
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(TableName.Project)) {
    const hasDefaultRoleCol = await knex.schema.hasColumn(TableName.Project, "defaultMembershipRole");

    if (hasDefaultRoleCol) {
      await knex.schema.alterTable(TableName.Project, (tb) => {
        tb.dropColumn("defaultMembershipRole");
      });
    }
  }
}
