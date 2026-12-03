import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";

import {
  AGENT_VAULT_LLM_USAGE_COUNTERS,
  AGENT_VAULT_LLM_USAGE_KEY_COLUMNS,
  AGENT_VAULT_LLM_USAGE_MAX_COUNTER,
  capSessionLlmUnknownRows,
  capSessionLlmUsageRows,
  llmUnknownRowKey,
  llmUsageRowKey,
  TLlmUnknownUsageRowDelta,
  TLlmUsageCounters,
  TLlmUsageRowDelta,
  TLlmUsageRowKey
} from "./agent-vault-llm-usage-fns";

export type TAgentVaultLlmUsageDALFactory = ReturnType<typeof agentVaultLlmUsageDALFactory>;

// Both sides are already at most AGENT_VAULT_LLM_USAGE_MAX_COUNTER, so the sum fits a bigint before LEAST caps it.
const addExcluded = (conn: Knex, table: TableName, columns: readonly string[]) =>
  Object.fromEntries(
    columns.map((column) => [
      column,
      conn.raw(`LEAST(?? + excluded.??, ?)`, [`${table}.${column}`, column, AGENT_VAULT_LLM_USAGE_MAX_COUNTER])
    ])
  );

export const agentVaultLlmUsageDALFactory = (db: TDbClient) => {
  // Chunks from several proxies add up rather than overwrite each other. Run it in the transaction of
  // `agentVaultSessionStatsDAL.claimChunk`, whose session lock keeps the row caps exact when two chunks arrive at once.
  const addChunkUsage = async (
    sessionId: string,
    { rows, unknownRows }: { rows: TLlmUsageRowDelta[]; unknownRows: TLlmUnknownUsageRowDelta[] },
    tx: Knex
  ) => {
    try {
      if (rows.length) {
        const existing = (await tx(TableName.AgentVaultSessionLlmUsage)
          .where({ sessionId })
          .select(...AGENT_VAULT_LLM_USAGE_KEY_COLUMNS)) as TLlmUsageRowKey[];
        const capped = capSessionLlmUsageRows(rows, new Set(existing.map(llmUsageRowKey)));
        await tx(TableName.AgentVaultSessionLlmUsage)
          .insert(capped.map((row) => ({ sessionId, ...row })))
          .onConflict(["sessionId", ...AGENT_VAULT_LLM_USAGE_KEY_COLUMNS])
          .merge(addExcluded(tx, TableName.AgentVaultSessionLlmUsage, AGENT_VAULT_LLM_USAGE_COUNTERS));
      }

      if (unknownRows.length) {
        const existing = (await tx(TableName.AgentVaultSessionLlmUnknownUsage)
          .where({ sessionId })
          .select("provider", "reason")) as { provider: string; reason: string }[];
        const capped = capSessionLlmUnknownRows(unknownRows, new Set(existing.map(llmUnknownRowKey)));
        await tx(TableName.AgentVaultSessionLlmUnknownUsage)
          .insert(capped.map((row) => ({ sessionId, ...row })))
          .onConflict(["sessionId", "provider", "reason"])
          .merge(addExcluded(tx, TableName.AgentVaultSessionLlmUnknownUsage, ["requests"]));
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "Add agent vault session LLM usage" });
    }
  };

  const findBySessionIds = async (sessionIds: string[]) => {
    if (!sessionIds.length) return { rows: [], unknownRows: [] };
    try {
      const conn = db.replicaNode();
      const [rows, unknownRows] = await Promise.all([
        conn(TableName.AgentVaultSessionLlmUsage)
          .whereIn("sessionId", sessionIds)
          .select("sessionId", "provider", "model", ...AGENT_VAULT_LLM_USAGE_COUNTERS),
        conn(TableName.AgentVaultSessionLlmUnknownUsage)
          .whereIn("sessionId", sessionIds)
          .select("sessionId", "provider", "reason", "requests")
      ]);
      // bigint columns, which pg returns as strings
      return {
        rows: (rows as Record<string, string>[]).map((row) => ({
          sessionId: row.sessionId,
          provider: row.provider,
          model: row.model,
          ...(Object.fromEntries(
            AGENT_VAULT_LLM_USAGE_COUNTERS.map((column) => [column, Number(row[column])])
          ) as TLlmUsageCounters)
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
