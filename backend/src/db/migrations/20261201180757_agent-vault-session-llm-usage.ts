import { Knex } from "knex";

import { TableName } from "../schemas";
import { createOnUpdateTrigger, dropOnUpdateTrigger } from "../utils";

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.AgentVaultSessionLlmUsage))) {
    await knex.schema.createTable(TableName.AgentVaultSessionLlmUsage, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("sessionId").notNullable();
      t.foreign("sessionId").references("id").inTable(TableName.AgentVaultSession).onDelete("CASCADE");

      // One row per pricing input, so a wrong list price can be corrected by recomputing the rows it priced. Empty, not
      // null, when the proxy didn't report one, so the unique key still merges those rows.
      t.string("provider", 32).notNullable();
      t.string("model", 128).notNullable().defaultTo("");
      t.string("speed", 32).notNullable().defaultTo("");
      t.string("serviceTier", 32).notNullable().defaultTo("");
      t.string("inferenceGeo", 32).notNullable().defaultTo("");
      t.string("promptBand", 32).notNullable().defaultTo("");

      t.bigint("requests").notNullable().defaultTo(0);
      // Iterations, which a request with a fallback or compaction step has more of than requests. The estimate is
      // whole only when every call was priced, whichever model answered.
      t.bigint("calls").notNullable().defaultTo(0);
      t.bigint("unpricedCalls").notNullable().defaultTo(0);
      t.bigint("inputTokens").notNullable().defaultTo(0);
      t.bigint("outputTokens").notNullable().defaultTo(0);
      t.bigint("cacheReadInputTokens").notNullable().defaultTo(0);
      t.bigint("cacheWrite5mInputTokens").notNullable().defaultTo(0);
      t.bigint("cacheWrite1hInputTokens").notNullable().defaultTo(0);
      t.bigint("cacheWrite30mInputTokens").notNullable().defaultTo(0);
      t.bigint("cacheWrite12hInputTokens").notNullable().defaultTo(0);
      t.bigint("webSearchRequests").notNullable().defaultTo(0);
      // Priced when the chunk arrived, so a later price change never rewrites what a session cost.
      t.bigint("estimatedCostNanoUsd").notNullable().defaultTo(0);
      t.bigint("unpricedRequests").notNullable().defaultTo(0);

      t.timestamps(true, true, true);

      t.unique(["sessionId", "provider", "model", "speed", "serviceTier", "inferenceGeo", "promptBand"], {
        indexName: "agent_vault_session_llm_usage_key_unique"
      });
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

  // A proxy asks for a chunk's upload link again when the bucket refuses it, so a chunk's counts and usage are added
  // only the first time its ID arrives.
  if (!(await knex.schema.hasTable(TableName.AgentVaultSessionCountedChunk))) {
    await knex.schema.createTable(TableName.AgentVaultSessionCountedChunk, (t) => {
      t.uuid("id", { primaryKey: true }).defaultTo(knex.fn.uuid());
      t.uuid("sessionId").notNullable();
      t.foreign("sessionId").references("id").inTable(TableName.AgentVaultSession).onDelete("CASCADE");
      t.string("proxyId", 36).notNullable();
      t.uuid("chunkId").notNullable();
      t.timestamps(true, true, true);

      t.unique(["sessionId", "proxyId", "chunkId"], { indexName: "agent_vault_session_counted_chunks_unique" });
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(TableName.AgentVaultSessionCountedChunk);

  await dropOnUpdateTrigger(knex, TableName.AgentVaultSessionLlmUnknownUsage);
  await knex.schema.dropTableIfExists(TableName.AgentVaultSessionLlmUnknownUsage);

  await dropOnUpdateTrigger(knex, TableName.AgentVaultSessionLlmUsage);
  await knex.schema.dropTableIfExists(TableName.AgentVaultSessionLlmUsage);
}
