import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { utcDayStamp } from "@app/lib/dates";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";

const PARTITION_LOCK_TIMEOUT = "500ms";
const PARTITION_STATEMENT_TIMEOUT = "2s";
const ANALYTICS_VIEW_SOURCE_PARTITION = "intermediate_certificate_requests";

type TPartitionTable = { schema: string; table: string };

export enum PartitionCreateResult {
  Created = "created",
  DefaultHoldsRows = "default-holds-rows",
  Busy = "busy"
}

export enum PartitionDropResult {
  Dropped = "dropped",
  Occupied = "occupied",
  Busy = "busy"
}

export type TCertificateRequestPartition = TPartitionTable & {
  isDefault: boolean;
  isAnalyticsViewSource: boolean;
  from: Date | null;
  to: Date | null;
};

export type TCertificateRequestPartitionDALFactory = ReturnType<typeof certificateRequestPartitionDALFactory>;

export const certificateRequestPartitionDALFactory = (db: TDbClient) => {
  const $runPartitionDdl = <T>(statement: (tx: Knex.Transaction) => Promise<T>) =>
    db.transaction(
      async (tx) => {
        await tx.raw(`SET LOCAL lock_timeout = '${PARTITION_LOCK_TIMEOUT}'`);
        await tx.raw(`SET LOCAL statement_timeout = '${PARTITION_STATEMENT_TIMEOUT}'`);
        return statement(tx);
      },
      { isolationLevel: "read committed" }
    );

  const $quoteIdentifier = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

  const $qualifiedName = ({ schema, table }: TPartitionTable) =>
    `${$quoteIdentifier(schema)}.${$quoteIdentifier(table)}`;

  const $hasRows = async (tx: Knex, partition: TPartitionTable) => {
    const { rows } = await tx.raw<{ rows: { hasRows: boolean }[] }>(
      `SELECT EXISTS (SELECT 1 FROM ${$qualifiedName(partition)}) AS "hasRows"`
    );
    return rows[0].hasRows;
  };

  const $listTablesLockedByDrop = async (tx: Knex, partition: TPartitionTable) => {
    const { rows } = await tx.raw<{ rows: TPartitionTable[] }>(
      `WITH target AS (
        SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ? AND c.relname = ?
      ), locked AS (
        SELECT ?::regclass::oid AS oid
        UNION SELECT oid FROM target
        UNION SELECT p.partdefid FROM pg_partitioned_table p WHERE p.partrelid = ?::regclass AND p.partdefid <> 0
        UNION SELECT con.confrelid FROM pg_constraint con JOIN target t ON con.conrelid = t.oid WHERE con.contype = 'f'
        UNION SELECT con.conrelid FROM pg_constraint con
          WHERE con.contype = 'f' AND (con.confrelid = ?::regclass OR con.confrelid IN (SELECT oid FROM target))
      )
      SELECT n.nspname AS schema, c.relname AS "table"
      FROM locked l JOIN pg_class c ON c.oid = l.oid JOIN pg_namespace n ON n.oid = c.relnamespace`,
      [
        partition.schema,
        partition.table,
        TableName.CertificateRequests,
        TableName.CertificateRequests,
        TableName.CertificateRequests
      ]
    );
    return rows;
  };

  const listPartitions = async (): Promise<TCertificateRequestPartition[]> => {
    try {
      const { rows } = await $runPartitionDdl((tx) =>
        tx.raw<{ rows: TCertificateRequestPartition[] }>(
          `SELECT n.nspname AS schema, c.relname AS "table",
          c.oid = p.partdefid AS "isDefault",
          c.relname = ? AS "isAnalyticsViewSource",
          (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'FROM \\(''([^'']+)''\\)'))[1]::timestamptz AS "from",
          (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'TO \\(''([^'']+)''\\)'))[1]::timestamptz AS "to"
        FROM pg_partitioned_table p
        JOIN pg_inherits i ON i.inhparent = p.partrelid
        JOIN pg_class c ON c.oid = i.inhrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE p.partrelid = ?::regclass`,
          [ANALYTICS_VIEW_SOURCE_PARTITION, TableName.CertificateRequests]
        )
      );
      return rows;
    } catch (error) {
      throw new DatabaseError({ error, name: "List certificate request partitions" });
    }
  };

  const dropPartitionIfEmpty = async (partition: TPartitionTable) => {
    let isTakingLocks = false;
    try {
      return await $runPartitionDdl(async (tx) => {
        if (await $hasRows(tx, partition)) return PartitionDropResult.Occupied;
        const lockedTables = (await $listTablesLockedByDrop(tx, partition)).map(
          (table) => `ONLY ${$qualifiedName(table)}`
        );
        isTakingLocks = true;
        await tx.raw(`LOCK TABLE ${lockedTables.join(", ")} IN ACCESS EXCLUSIVE MODE NOWAIT`);
        isTakingLocks = false;
        if (await $hasRows(tx, partition)) return PartitionDropResult.Occupied;
        await tx.raw(`ALTER TABLE ?? DETACH PARTITION ${$qualifiedName(partition)}`, [TableName.CertificateRequests]);
        await tx.raw(`DROP TABLE ${$qualifiedName(partition)}`);
        return PartitionDropResult.Dropped;
      });
    } catch (error) {
      if (isTakingLocks && hasPostgresErrorCode(error, DatabaseErrorCode.LockNotAvailable)) {
        return PartitionDropResult.Busy;
      }
      throw new DatabaseError({ error, name: "Drop empty certificate request partition" });
    }
  };

  const $listTablesLockedByCreate = async (tx: Knex) => {
    const { rows } = await tx.raw<{ rows: (TPartitionTable & { isPartitionTree: boolean })[] }>(
      `WITH locked AS (
        SELECT ?::regclass::oid AS oid, true AS "isPartitionTree"
        UNION SELECT p.partdefid, true FROM pg_partitioned_table p WHERE p.partrelid = ?::regclass AND p.partdefid <> 0
        UNION SELECT con.confrelid, false FROM pg_constraint con WHERE con.contype = 'f' AND con.conrelid = ?::regclass
        UNION SELECT con.conrelid, false FROM pg_constraint con WHERE con.contype = 'f' AND con.confrelid = ?::regclass
      )
      SELECT n.nspname AS schema, c.relname AS "table", l."isPartitionTree"
      FROM locked l JOIN pg_class c ON c.oid = l.oid JOIN pg_namespace n ON n.oid = c.relnamespace`,
      [
        TableName.CertificateRequests,
        TableName.CertificateRequests,
        TableName.CertificateRequests,
        TableName.CertificateRequests
      ]
    );
    return rows;
  };

  const createPartition = async ({ from, to }: { from: Date; to: Date }) => {
    let isTakingLocks = false;
    try {
      return await $runPartitionDdl(async (tx) => {
        const { rows } = await tx.raw<{ rows: { hasRows: boolean }[] }>(
          `SELECT EXISTS (SELECT 1 FROM ?? WHERE "createdAt" >= ? AND "createdAt" < ?) AS "hasRows"`,
          [TableName.CertificateRequests, from, to]
        );
        if (rows[0].hasRows) return PartitionCreateResult.DefaultHoldsRows;
        const lockedTables = await $listTablesLockedByCreate(tx);
        const lockStatement = (tables: TPartitionTable[], mode: string) =>
          `LOCK TABLE ${tables.map((table) => `ONLY ${$qualifiedName(table)}`).join(", ")} IN ${mode} MODE NOWAIT`;
        isTakingLocks = true;
        await tx.raw(
          lockStatement(
            lockedTables.filter(({ isPartitionTree }) => isPartitionTree),
            "ACCESS EXCLUSIVE"
          )
        );
        const referencedTables = lockedTables.filter(({ isPartitionTree }) => !isPartitionTree);
        if (referencedTables.length) await tx.raw(lockStatement(referencedTables, "SHARE ROW EXCLUSIVE"));
        isTakingLocks = false;
        const name = `${TableName.CertificateRequests}_${utcDayStamp(from)}_${utcDayStamp(to)}`;
        await tx.raw(
          `CREATE TABLE ?? PARTITION OF ?? FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
          [name, TableName.CertificateRequests]
        );
        return PartitionCreateResult.Created;
      });
    } catch (error) {
      if (isTakingLocks && hasPostgresErrorCode(error, DatabaseErrorCode.LockNotAvailable)) {
        return PartitionCreateResult.Busy;
      }
      throw new DatabaseError({ error, name: "Create certificate request partition" });
    }
  };

  return { listPartitions, dropPartitionIfEmpty, createPartition };
};
