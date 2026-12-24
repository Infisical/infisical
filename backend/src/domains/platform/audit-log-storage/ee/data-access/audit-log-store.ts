import knex, { type Knex } from "knex";

import { TableName, type TAuditLogs } from "@app/db/schemas";
import type { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DependencyTimeoutError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray } from "@app/lib/fn";
import { selectAllTableCols } from "@app/lib/knex";

import { AuditLogExport } from "../models/audit-log-export";
import type {
  TAuditLogActorCount,
  TAuditLogBatches,
  TAuditLogDateActorCount,
  TAuditLogPage,
  TAuditLogRead,
  TAuditLogReader,
  TAuditLogStore,
  TAuditLogView,
  TProjectAuditLogEventCountQuery
} from "../services/dependencies";
import { compileMetadataScope } from "./metadata-scope-sql";

const INSERT_CHUNK_SIZE = 1000;
const READ_TIMEOUT_MS = 120_000;
const PRUNE_STATEMENT_TIMEOUT_MS = 10 * 60 * 1000;

const COLUMN = {
  orgId: `${TableName.AuditLog}.orgId`,
  projectId: `${TableName.AuditLog}.projectId`,
  eventType: `${TableName.AuditLog}.eventType`,
  createdAt: `"${TableName.AuditLog}"."createdAt"`
};

const readOrTimeout = async <T>(
  query: Knex.QueryBuilder,
  timeoutMessage: string,
  timeoutMs = READ_TIMEOUT_MS
): Promise<T> => {
  try {
    return (await query.timeout(timeoutMs)) as T;
  } catch (error) {
    if (error instanceof knex.KnexTimeoutError) {
      throw new DependencyTimeoutError({ message: timeoutMessage, cause: error });
    }
    throw new DatabaseError({ error });
  }
};

export class AuditLogStore implements TAuditLogStore, TAuditLogReader {
  readonly backend = "postgres" as const;

  constructor(private readonly connection: TStoreConnection) {}

  // Several statements for a big batch: run it in a transaction so a batch lands whole or not at all.
  async insertBatch(rows: TAuditLogs[]): Promise<void> {
    if (rows.length === 0) return;
    try {
      for (const chunk of chunkArray(rows, INSERT_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop
        await this.connection.writer()(TableName.AuditLog).insert(chunk).onConflict().ignore();
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertAuditLogs" });
    }
  }

  async find(read: TAuditLogRead, page: TAuditLogPage, options?: TReadOptions): Promise<TAuditLogView[]> {
    return readOrTimeout<TAuditLogView[]>(
      this.matching(read, options)
        .select(selectAllTableCols(TableName.AuditLog))
        .limit(page.limit)
        .offset(page.offset)
        .orderBy(`${TableName.AuditLog}.createdAt`, "desc"),
      "Failed to fetch audit logs due to timeout. Add more search filters."
    );
  }

  // No ORDER BY: the count only needs to know whether matches run past the limit, and sorting the window keeps
  // reading after it is already full.
  async countMatches(read: TAuditLogRead, limit: number, options?: TReadOptions): Promise<number> {
    const rows = await readOrTimeout<unknown[]>(
      this.matching(read, options).select(this.connection.reader(options).raw("1")).limit(limit),
      "Failed to count audit logs due to timeout. Add more search filters."
    );
    return rows.length;
  }

  // Every batch reads from one replica, so a replica that lags another can't skip or repeat logs between batches.
  openBatches(read: TAuditLogRead): TAuditLogBatches {
    const reader = this.connection.reader();
    let cursor: { createdAt: string; id: string } | null = null;
    return {
      next: async (limit, timeoutMs) => {
        const query = AuditLogStore.matchingOn(reader, read);
        if (cursor) {
          void query.whereRaw(
            `${COLUMN.createdAt} <= ?::timestamptz AND (${COLUMN.createdAt} < ?::timestamptz OR "${TableName.AuditLog}"."id" < ?::uuid)`,
            [cursor.createdAt, cursor.createdAt, cursor.id]
          );
        }
        // The cursor keeps createdAt's microseconds, which a JS Date drops, so logs in the same millisecond aren't
        // skipped.
        const rows = await readOrTimeout<Array<TAuditLogView & { cursorCreatedAt: string }>>(
          query
            .select(selectAllTableCols(TableName.AuditLog))
            .select(
              reader.raw(
                `to_char(${COLUMN.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorCreatedAt"`
              )
            )
            .orderBy(`${TableName.AuditLog}.createdAt`, "desc")
            .orderBy(`${TableName.AuditLog}.id`, "desc")
            .limit(limit),
          AuditLogExport.TIMEOUT_MESSAGE,
          timeoutMs
        );
        const last = rows.at(-1);
        if (last) cursor = { createdAt: last.cursorCreatedAt, id: last.id };
        return rows.map(({ cursorCreatedAt: _cursorCreatedAt, ...log }) => log);
      }
    };
  }

  async countProjectEventsByDateAndActor(
    query: TProjectAuditLogEventCountQuery,
    options?: TReadOptions
  ): Promise<TAuditLogDateActorCount[]> {
    const reader = this.connection.reader(options);
    try {
      return (await this.projectEvents(query, options)
        .select(
          reader.raw(`DATE(${COLUMN.createdAt}) as date`),
          `${TableName.AuditLog}.actor`,
          `${TableName.AuditLog}.actorMetadata`
        )
        .groupByRaw(
          `DATE(${COLUMN.createdAt}), "${TableName.AuditLog}"."actor", "${TableName.AuditLog}"."actorMetadata"`
        )
        .select(reader.raw("COUNT(*)::int as count"))
        .timeout(READ_TIMEOUT_MS)) as TAuditLogDateActorCount[];
    } catch (error) {
      throw new DatabaseError({ error, name: "CountProjectEventsByDateAndActor" });
    }
  }

  async countProjectEventsByAuthMethod(
    query: TProjectAuditLogEventCountQuery,
    options?: TReadOptions
  ): Promise<TAuditLogActorCount[]> {
    try {
      return (await this.projectEvents(query, options)
        .select(`${TableName.AuditLog}.actor`, `${TableName.AuditLog}.actorMetadata`)
        .groupBy(`${TableName.AuditLog}.actor`, `${TableName.AuditLog}.actorMetadata`)
        .select(this.connection.reader(options).raw("COUNT(*)::int as count"))
        .timeout(READ_TIMEOUT_MS)) as TAuditLogActorCount[];
    } catch (error) {
      throw new DatabaseError({ error, name: "CountProjectEventsByAuthMethod" });
    }
  }

  // createdAt bounds the scan to the partitions that can hold expired logs.
  async deleteExpired(before: Date, limit: number): Promise<number> {
    const writer = this.connection.writer();
    try {
      await writer.raw(`SET LOCAL statement_timeout = ${PRUNE_STATEMENT_TIMEOUT_MS}`);
      const expired = writer(TableName.AuditLog)
        .where("expiresAt", "<", before)
        .where("createdAt", "<", before)
        .select("id")
        .limit(limit);
      const deleted = (await writer(TableName.AuditLog).whereIn("id", expired).del().returning("id")) as {
        id: string;
      }[];
      return deleted.length;
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteExpiredAuditLogs" });
    }
  }

  // Sums the parent table and its partitions. Falls back to reltuples for tables never analyzed, whose live tuple
  // count is 0.
  async getApproximateRowCount(options?: TReadOptions): Promise<number> {
    const reader = this.connection.reader(options);
    try {
      const result = await reader.raw<{ rows: Array<{ count: string | number }> }>(
        `SELECT COALESCE(SUM(s.n_live_tup), 0)::bigint AS count
         FROM pg_stat_user_tables s
         JOIN pg_class c ON s.relname = c.relname
         WHERE c.oid = ?::regclass
            OR c.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent = ?::regclass)`,
        [TableName.AuditLog, TableName.AuditLog]
      );
      const count = Number(result.rows?.[0]?.count ?? 0);
      if (count > 0) return count;

      const fallback = await reader.raw<{ rows: Array<{ count: string | number }> }>(
        `SELECT COALESCE(SUM(GREATEST(c.reltuples, 0)), 0)::bigint AS count
         FROM pg_class c
         WHERE c.oid = ?::regclass
            OR c.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent = ?::regclass)`,
        [TableName.AuditLog, TableName.AuditLog]
      );
      return Number(fallback.rows?.[0]?.count ?? 0);
    } catch (error) {
      throw new DatabaseError({ error, name: "GetAuditLogApproximateRowCount" });
    }
  }

  private projectEvents(query: TProjectAuditLogEventCountQuery, options?: TReadOptions) {
    return this.connection
      .reader(options)(TableName.AuditLog)
      .where(COLUMN.orgId, query.orgId)
      .where(COLUMN.projectId, query.projectId)
      .whereIn(COLUMN.eventType, query.eventTypes)
      .whereRaw(`${COLUMN.createdAt} >= ?::timestamptz`, [query.startDate])
      .whereRaw(`${COLUMN.createdAt} < ?::timestamptz`, [query.endDate]);
  }

  private matching(read: TAuditLogRead, options?: TReadOptions) {
    return AuditLogStore.matchingOn(this.connection.reader(options), read);
  }

  private static matchingOn(reader: Knex, { filter, scopes }: TAuditLogRead) {
    const query = reader(TableName.AuditLog)
      .where(COLUMN.orgId, filter.orgId)
      .whereRaw(`${COLUMN.createdAt} >= ?::timestamptz`, [filter.startDate])
      .andWhereRaw(`${COLUMN.createdAt} < ?::timestamptz`, [filter.endDate]);

    if (filter.projectId) void query.where(COLUMN.projectId, filter.projectId);
    if (filter.userAgentType) void query.where("userAgentType", filter.userAgentType);

    scopes.forEach((scope) => {
      const { sql, bindings } = compileMetadataScope(scope);
      void query.whereRaw(sql, bindings);
    });

    const actorMatch = filter.actorMetadataMatch;
    if (actorMatch) {
      void query.whereRaw(`"actorMetadata" @> jsonb_build_object(?::text, ?::text)`, [
        actorMatch.key,
        actorMatch.value
      ]);
    }

    Object.entries(filter.eventMetadata ?? {}).forEach(([key, value]) => {
      void query.whereRaw(`"eventMetadata" @> jsonb_build_object(?::text, ?::text)`, [key, value]);
    });

    // Containment (@>) so the GIN index on eventMetadata serves these; environment and path share one lookup.
    const { secretFilters } = filter;
    if (secretFilters?.environment || secretFilters?.secretPath) {
      void query.whereRaw(`"eventMetadata" @> ?::jsonb`, [
        JSON.stringify({
          ...(secretFilters.environment && { environment: secretFilters.environment }),
          ...(secretFilters.secretPath && { secretPath: secretFilters.secretPath })
        })
      ]);
    }
    // A multi-secret event lists its keys under `secrets`.
    if (secretFilters?.secretKey) {
      void query.whereRaw(`("eventMetadata" @> ?::jsonb OR "eventMetadata"->'secrets' @> ?::jsonb)`, [
        JSON.stringify({ secretKey: secretFilters.secretKey }),
        JSON.stringify([{ secretKey: secretFilters.secretKey }])
      ]);
    }

    if (filter.actorType) void query.where("actor", filter.actorType);
    if (filter.eventTypes) void query.whereIn("eventType", filter.eventTypes);
    if (filter.excludedEventTypes) void query.whereNotIn("eventType", filter.excludedEventTypes);

    return query;
  }
}
