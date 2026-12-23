import { Knex } from "knex";

import { TableName } from "../schemas";

const COLUMN = "availableThroughMcpGateways";

export async function up(knex: Knex): Promise<void> {
  // Adding the column takes ACCESS EXCLUSIVE on agent_vault_services for a moment, and every resolve and proxy poll
  // reads it. Fail and retry the deploy rather than queue them behind a long-running transaction on that table.
  await knex.raw("SET LOCAL lock_timeout = '10s'");

  if (!(await knex.schema.hasColumn(TableName.AgentVaultService, COLUMN))) {
    await knex.schema.alterTable(TableName.AgentVaultService, (t) => {
      // Only read for the types an MCP gateway can serve as tools (postgres, cockroachdb); MCP services ignore it.
      t.boolean(COLUMN).notNullable().defaultTo(true);
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw("SET LOCAL lock_timeout = '10s'");

  if (await knex.schema.hasColumn(TableName.AgentVaultService, COLUMN)) {
    await knex.schema.alterTable(TableName.AgentVaultService, (t) => {
      t.dropColumn(COLUMN);
    });
  }
}
