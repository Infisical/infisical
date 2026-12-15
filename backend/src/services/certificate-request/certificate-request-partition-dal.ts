import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { utcDayStamp } from "@app/lib/dates";
import { DatabaseError } from "@app/lib/errors";

const PARTITION_LOCK_TIMEOUT = "500ms";
const PARTITION_STATEMENT_TIMEOUT = "2s";
const ANALYTICS_VIEW_SOURCE_PARTITION = "intermediate_certificate_requests";

export type TCertificateRequestPartition = {
  name: string;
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

  const $hasRows = async (tx: Knex, name: string) => {
    const { rows } = await tx.raw<{ rows: { hasRows: boolean }[] }>(
      `SELECT EXISTS (SELECT 1 FROM ${name}) AS "hasRows"`
    );
    return rows[0].hasRows;
  };

  const listPartitions = async (): Promise<TCertificateRequestPartition[]> => {
    try {
      const { rows } = await $runPartitionDdl((tx) =>
        tx.raw<{ rows: TCertificateRequestPartition[] }>(
          `SELECT format('%I.%I', n.nspname, c.relname) AS name,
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

  const dropPartitionIfEmpty = async (name: string) => {
    try {
      return await $runPartitionDdl(async (tx) => {
        if (await $hasRows(tx, name)) return false;
        await tx.raw(`LOCK TABLE ONLY ?? IN ACCESS EXCLUSIVE MODE`, [TableName.CertificateRequests]);
        if (await $hasRows(tx, name)) return false;
        await tx.raw(`ALTER TABLE ?? DETACH PARTITION ${name}`, [TableName.CertificateRequests]);
        await tx.raw(`DROP TABLE ${name}`);
        return true;
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "Drop empty certificate request partition" });
    }
  };

  const createPartition = async ({ from, to }: { from: Date; to: Date }) => {
    try {
      return await $runPartitionDdl(async (tx) => {
        const { rows } = await tx.raw<{ rows: { hasRows: boolean }[] }>(
          `SELECT EXISTS (SELECT 1 FROM ?? WHERE "createdAt" >= ? AND "createdAt" < ?) AS "hasRows"`,
          [TableName.CertificateRequests, from, to]
        );
        if (rows[0].hasRows) return false;
        const name = `${TableName.CertificateRequests}_${utcDayStamp(from)}_${utcDayStamp(to)}`;
        await tx.raw(
          `CREATE TABLE ?? PARTITION OF ?? FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
          [name, TableName.CertificateRequests]
        );
        return true;
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "Create certificate request partition" });
    }
  };

  return { listPartitions, dropPartitionIfEmpty, createPartition };
};
