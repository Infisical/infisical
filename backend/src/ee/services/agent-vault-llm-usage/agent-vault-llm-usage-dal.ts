import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";

import { TLlmUnknownUsageRowDelta, TLlmUsageRowDelta } from "./agent-vault-llm-usage-fns";

export type TAgentVaultLlmUsageDALFactory = ReturnType<typeof agentVaultLlmUsageDALFactory>;

const USAGE_COUNTERS = [
  "requests",
  "inputTokens",
  "outputTokens",
  "cacheReadInputTokens",
  "cacheWrite5mInputTokens",
  "cacheWrite1hInputTokens",
  "webSearchRequests",
  "estimatedCostNanoUsd",
  "unpricedRequests"
] as const;

const addExcluded = (db: TDbClient, table: TableName, columns: readonly string[]) =>
  Object.fromEntries(columns.map((column) => [column, db.raw(`?? + excluded.??`, [`${table}.${column}`, column])]));

export const agentVaultLlmUsageDALFactory = (db: TDbClient) => {
  // One statement per table, so chunks from several proxies add up rather than overwrite each other. The caller
  // passes rows with distinct keys in a fixed order.
  const addChunkUsage = async (
    sessionId: string,
    { rows, unknownRows }: { rows: TLlmUsageRowDelta[]; unknownRows: TLlmUnknownUsageRowDelta[] }
  ) => {
    try {
      if (rows.length) {
        await db(TableName.AgentVaultSessionLlmUsage)
          .insert(rows.map((row) => ({ sessionId, ...row })))
          .onConflict(["sessionId", "provider", "model"])
          .merge(addExcluded(db, TableName.AgentVaultSessionLlmUsage, USAGE_COUNTERS));
      }
      if (unknownRows.length) {
        await db(TableName.AgentVaultSessionLlmUnknownUsage)
          .insert(unknownRows.map((row) => ({ sessionId, ...row })))
          .onConflict(["sessionId", "provider", "reason"])
          .merge(addExcluded(db, TableName.AgentVaultSessionLlmUnknownUsage, ["requests"]));
      }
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
        .select("sessionId", "provider", "model", ...USAGE_COUNTERS);
      const unknownRows = await conn(TableName.AgentVaultSessionLlmUnknownUsage)
        .whereIn("sessionId", sessionIds)
        .select("sessionId", "provider", "reason", "requests");
      // bigint columns, which pg returns as strings
      return {
        rows: (rows as Record<string, string>[]).map((row) => ({
          sessionId: row.sessionId,
          provider: row.provider,
          model: row.model,
          ...(Object.fromEntries(USAGE_COUNTERS.map((column) => [column, Number(row[column])])) as Pick<
            TLlmUsageRowDelta,
            (typeof USAGE_COUNTERS)[number]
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
