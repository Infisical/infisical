import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.AgentVaultSessionLlmUsage))) {
    await knex.schema.createTable(TableName.AgentVaultSessionLlmUsage, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("sessionId").notNullable();
      t.foreign("sessionId").references("id").inTable(TableName.AgentVaultSession).onDelete("CASCADE");

      t.string("provider", 32).notNullable();
      // Empty, not null, when the provider's response named no model, so the unique key still merges those rows.
      t.string("model", 128).notNullable().defaultTo("");

      t.bigint("requests").notNullable().defaultTo(0);
      t.bigint("inputTokens").notNullable().defaultTo(0);
      t.bigint("outputTokens").notNullable().defaultTo(0);
      t.bigint("cacheReadInputTokens").notNullable().defaultTo(0);
      t.bigint("cacheWrite5mInputTokens").notNullable().defaultTo(0);
      t.bigint("cacheWrite1hInputTokens").notNullable().defaultTo(0);
      t.bigint("webSearchRequests").notNullable().defaultTo(0);
      // Priced when the chunk arrived, so a later price change never rewrites what a session cost.
      t.bigint("estimatedCostNanoUsd").notNullable().defaultTo(0);
      t.bigint("unpricedRequests").notNullable().defaultTo(0);

      t.timestamps(true, true, true);

      t.unique(["sessionId", "provider", "model"]);
    });

    await createOnUpdateTrigger(knex, TableName.AgentVaultSessionLlmUsage);
  }

  if (!(await knex.schema.hasTable(TableName.AgentVaultSessionLlmUnknownUsage))) {
    await knex.schema.createTable(TableName.AgentVaultSessionLlmUnknownUsage, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("sessionId").notNullable();
      t.foreign("sessionId").references("id").inTable(TableName.AgentVaultSession).onDelete("CASCADE");

      t.string("provider", 32).notNullable();
      t.string("reason", 32).notNullable();
      t.bigint("requests").notNullable().defaultTo(0);

      t.timestamps(true, true, true);

      t.unique(["sessionId", "provider", "reason"]);
    });

    await createOnUpdateTrigger(knex, TableName.AgentVaultSessionLlmUnknownUsage);
  }
}

export async function down(knex: Knex): Promise<void> {
  await dropOnUpdateTrigger(knex, TableName.AgentVaultSessionLlmUnknownUsage);
  await knex.schema.dropTableIfExists(TableName.AgentVaultSessionLlmUnknownUsage);

  await dropOnUpdateTrigger(knex, TableName.AgentVaultSessionLlmUsage);
  await knex.schema.dropTableIfExists(TableName.AgentVaultSessionLlmUsage);
}
