import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { PgSqlLock } from "@app/keystore/keystore";
import { DatabaseError } from "@app/lib/errors";

import {
  AGENT_VAULT_LLM_USAGE_COUNTERS,
  capSessionLlmUnknownRows,
  capSessionLlmUsageRows,
  llmUsageRowKey,
  TLlmUnknownUsageRowDelta,
  TLlmUsageRowDelta
} from "./agent-vault-llm-usage-fns";

export type TAgentVaultLlmUsageDALFactory = ReturnType<typeof agentVaultLlmUsageDALFactory>;

const addExcluded = (conn: Knex, table: TableName, columns: readonly string[]) =>
  Object.fromEntries(columns.map((column) => [column, conn.raw(`?? + excluded.??`, [`${table}.${column}`, column])]));

export const agentVaultLlmUsageDALFactory = (db: TDbClient) => {
  // Chunks from several proxies add up rather than overwrite each other. The session lock makes the row caps exact
  // when two chunks arrive at once, and keeps the transaction to a few small statements.
  const addChunkUsage = async (
    sessionId: string,
    { rows, unknownRows }: { rows: TLlmUsageRowDelta[]; unknownRows: TLlmUnknownUsageRowDelta[] }
  ) => {
    try {
      await db.transaction(async (tx) => {
        await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.AgentVaultSessionLlmUsage(sessionId)]);

        if (rows.length) {
          const existing = (await tx(TableName.AgentVaultSessionLlmUsage)
            .where({ sessionId })
            .select("provider", "model")) as { provider: string; model: string }[];
          const capped = capSessionLlmUsageRows(
            rows,
            new Set(existing.map((row) => llmUsageRowKey(row.provider, row.model)))
          );
          await tx(TableName.AgentVaultSessionLlmUsage)
            .insert(capped.map((row) => ({ sessionId, ...row })))
            .onConflict(["sessionId", "provider", "model"])
            .merge(addExcluded(tx, TableName.AgentVaultSessionLlmUsage, AGENT_VAULT_LLM_USAGE_COUNTERS));
        }

        if (unknownRows.length) {
          const existing = (await tx(TableName.AgentVaultSessionLlmUnknownUsage)
            .where({ sessionId })
            .select("provider", "reason")) as { provider: string; reason: string }[];
          const capped = capSessionLlmUnknownRows(
            unknownRows,
            new Set(existing.map((row) => llmUsageRowKey(row.provider, row.reason)))
          );
          await tx(TableName.AgentVaultSessionLlmUnknownUsage)
            .insert(capped.map((row) => ({ sessionId, ...row })))
            .onConflict(["sessionId", "provider", "reason"])
            .merge(addExcluded(tx, TableName.AgentVaultSessionLlmUnknownUsage, ["requests"]));
        }
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "Add agent vault session LLM usage" });
    }
  };

  const findBySessionIds = async (sessionIds: string[], tx?: Knex) => {
    if (!sessionIds.length) return { rows: [], unknownRows: [] };
    try {
      const conn = tx || db.replicaNode();
      const rows = await conn(TableName.AgentVaultSessionLlmUsage)
        .whereIn("sessionId", sessionIds)
        .select("sessionId", "provider", "model", ...AGENT_VAULT_LLM_USAGE_COUNTERS);
      const unknownRows = await conn(TableName.AgentVaultSessionLlmUnknownUsage)
        .whereIn("sessionId", sessionIds)
        .select("sessionId", "provider", "reason", "requests");
      // bigint columns, which pg returns as strings
      return {
        rows: (rows as Record<string, string>[]).map((row) => ({
          sessionId: row.sessionId,
          provider: row.provider,
          model: row.model,
          ...(Object.fromEntries(AGENT_VAULT_LLM_USAGE_COUNTERS.map((column) => [column, Number(row[column])])) as Pick<
            TLlmUsageRowDelta,
            (typeof AGENT_VAULT_LLM_USAGE_COUNTERS)[number]
          >)
        })),
        unknownRows: (unknownRows as Record<string, string>[]).map((row) => ({
          sessionId: row.sessionId,
          provider: row.provider,
          reason: row.reason,
          requests: Number(row.requests)
        }))
      };
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault session LLM usage" });
    }
  };

  return { addChunkUsage, findBySessionIds };
};
