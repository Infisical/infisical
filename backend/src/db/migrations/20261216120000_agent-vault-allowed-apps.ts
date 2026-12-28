import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.AgentVaultAllowedAppConfig))) {
    await knex.schema.createTable(TableName.AgentVaultAllowedAppConfig, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());

      t.string("projectId", 36).notNullable().unique();
      t.foreign("projectId").references("id").inTable(TableName.Project).onDelete("CASCADE");

      // Recognized app key to whether members may connect it. A key missing here follows allowOtherApps. No database
      // default: the service always writes it, and the schema generator can't express a jsonb default.
      t.jsonb("apps").notNullable();
      t.boolean("allowOtherApps").notNullable().defaultTo(true);

      t.timestamps(true, true, true);
    });

    await createOnUpdateTrigger(knex, TableName.AgentVaultAllowedAppConfig);
  }
}

export async function down(knex: Knex): Promise<void> {
  await dropOnUpdateTrigger(knex, TableName.AgentVaultAllowedAppConfig);
  await knex.schema.dropTableIfExists(TableName.AgentVaultAllowedAppConfig);
}
