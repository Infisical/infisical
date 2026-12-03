import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { PgSqlLock } from "@app/keystore/keystore";
import { DatabaseError } from "@app/lib/errors";
import { ormify } from "@app/lib/knex";

export type TAgentVaultSessionStatsDALFactory = ReturnType<typeof agentVaultSessionStatsDALFactory>;

export const agentVaultSessionStatsDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.AgentVaultSessionStats);

  // True only the first time a chunk arrives. A proxy asks for a new upload link with the same chunk ID when the
  // bucket refuses one, and counting that again would inflate the session's counts and cost. Takes the session's
  // chunk-count lock for the rest of the transaction, which `addChunkUsage` relies on for its row caps.
  const claimChunk = async (sessionId: string, proxyId: string, chunkId: string, tx: Knex) => {
    try {
      await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.AgentVaultSessionChunkCounts(sessionId)]);
      const claimed = await tx(TableName.AgentVaultSessionCountedChunk)
        .insert({ sessionId, proxyId, chunkId })
        .onConflict(["sessionId", "proxyId", "chunkId"])
        .ignore()
        .returning("id");
      return claimed.length > 0;
    } catch (error) {
      throw new DatabaseError({ error, name: "Claim agent vault session log chunk" });
    }
  };

  // One statement, so concurrent chunks from several proxies add up rather than overwrite each other. A null
  // brokered count stays null, since NULL + n is NULL: the session's split is unknown from then on.
  const addChunkCounts = async (
    sessionId: string,
    counts: { requests: number; brokered: number | null },
    tx?: Knex
  ) => {
    try {
      await (tx || db)(TableName.AgentVaultSessionStats)
        .insert({ sessionId, requests: counts.requests, brokered: counts.brokered })
        .onConflict("sessionId")
        .merge({
          requests: db.raw(`?? + excluded.requests`, [`${TableName.AgentVaultSessionStats}.requests`]),
          brokered: db.raw(`?? + excluded.brokered`, [`${TableName.AgentVaultSessionStats}.brokered`])
        });
    } catch (error) {
      throw new DatabaseError({ error, name: "Add agent vault session chunk counts" });
    }
  };

  return { ...orm, claimChunk, addChunkCounts };
};
