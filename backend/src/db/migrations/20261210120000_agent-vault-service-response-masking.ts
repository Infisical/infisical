import { Knex } from "knex";

import { TableName } from "../schemas";

// NULL masks nothing. Only HTTP and MCP responses pass through the proxy as bodies it can rewrite, and the Go backend
// shares this table without the API's checks.
const CHECK_NAME = "agent_vault_services_response_masking_check";
const CHECK = `"responseMasking" IS NULL OR "type" IN ('http', 'mcp')`;

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn(TableName.AgentVaultService, "responseMasking"))) {
    await knex.schema.alterTable(TableName.AgentVaultService, (t) => {
      t.jsonb("responseMasking");
    });
  }

  await knex.raw(`ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??`, [TableName.AgentVaultService, CHECK_NAME]);
  // A new nullable column holds no row that could fail the check, so it is validated as it is added.
  await knex.raw(`ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (${CHECK})`, [TableName.AgentVaultService, CHECK_NAME]);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??`, [TableName.AgentVaultService, CHECK_NAME]);
  if (await knex.schema.hasColumn(TableName.AgentVaultService, "responseMasking")) {
    await knex.schema.alterTable(TableName.AgentVaultService, (t) => {
      t.dropColumn("responseMasking");
    });
  }
}
