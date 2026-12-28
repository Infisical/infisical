import { Knex } from "knex";

import { TableName } from "../schemas";

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(TableName.SamlConfig, "enableGroupSync")) {
    await knex(TableName.SamlConfig)
      .where("enableGroupSync", true)
      .whereNot("authProvider", "google-saml")
      .update({ enableGroupSync: false });
  }
}

export async function down(): Promise<void> {}
