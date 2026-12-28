import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName, TPamSessionEventChunksInsert } from "@app/db/schemas";
import { ormify } from "@app/lib/knex";

import { pamProjectIdsInOrgTree } from "../pam/pam-resource-limit-fns";
import { PamRecordingStorageBackend } from "./pam-recording-enums";

export type TPamSessionEventChunkDALFactory = ReturnType<typeof pamSessionEventChunkDALFactory>;

export const pamSessionEventChunkDALFactory = (db: TDbClient) => {
  const orm = ormify(db, TableName.PamSessionEventChunk);

  const findAllBySessionId = async (sessionId: string, tx?: Knex) => {
    return (tx || db.replicaNode())(TableName.PamSessionEventChunk)
      .where("sessionId", sessionId)
      .orderBy("chunkIndex", "asc")
      .select("*");
  };

  const findBySessionIdPaginated = async (
    sessionId: string,
    { offset, limit }: { offset: number; limit: number },
    tx?: Knex
  ) => {
    return (tx || db.replicaNode())(TableName.PamSessionEventChunk)
      .where("sessionId", sessionId)
      .orderBy("chunkIndex", "asc")
      .offset(offset)
      .limit(limit)
      .select("*");
  };

  const findByChunkIndex = async (sessionId: string, chunkIndex: number, tx?: Knex) => {
    return (tx || db.replicaNode())(TableName.PamSessionEventChunk).where({ sessionId, chunkIndex }).first();
  };

  // Resolves false when the chunk was already stored, so callers only count a chunk once.
  const insertIgnoreDuplicate = async (data: TPamSessionEventChunksInsert, tx?: Knex) => {
    const inserted = await (tx || db)(TableName.PamSessionEventChunk)
      .insert(data)
      .onConflict(["sessionId", "chunkIndex"])
      .ignore()
      .returning("id");
    return inserted.length > 0;
  };

  const sumPostgresBytesInOrgTree = async (rootOrgId: string, tx?: Knex) => {
    const conn = tx || db.replicaNode();
    const doc = (await conn(TableName.PamSessionEventChunk)
      .join(TableName.PamSession, `${TableName.PamSession}.id`, `${TableName.PamSessionEventChunk}.sessionId`)
      .whereIn(`${TableName.PamSession}.projectId`, pamProjectIdsInOrgTree(conn, rootOrgId))
      .where(`${TableName.PamSessionEventChunk}.storageBackend`, PamRecordingStorageBackend.Postgres)
      .sum({ total: `${TableName.PamSessionEventChunk}.ciphertextBytes` })
      .first()) as { total: string | null } | undefined;
    return Number(doc?.total ?? 0);
  };

  const sumPostgresBytesBySessionId = async (sessionId: string, tx?: Knex) => {
    const doc = (await (tx || db)(TableName.PamSessionEventChunk)
      .where({ sessionId, storageBackend: PamRecordingStorageBackend.Postgres })
      .sum({ total: "ciphertextBytes" })
      .first()) as { total: string | null } | undefined;
    return Number(doc?.total ?? 0);
  };

  return {
    ...orm,
    findAllBySessionId,
    findBySessionIdPaginated,
    findByChunkIndex,
    insertIgnoreDuplicate,
    sumPostgresBytesInOrgTree,
    sumPostgresBytesBySessionId
  };
};
