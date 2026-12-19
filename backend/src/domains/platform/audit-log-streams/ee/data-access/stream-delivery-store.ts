import { TableName, TAuditLogStreamOutbox } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { chunkArray, groupBy } from "@app/lib/fn";

import {
  StreamDelivery,
  StreamDeliveryOutcome,
  StreamDeliveryStatus,
  TStreamDeliveryPayload
} from "../models/stream-delivery";
import { TNewStreamDelivery, TOverdueStream, TStreamDeliveryStore } from "../services/dependencies";

const INSERT_CHUNK_SIZE = 1_000;
const STALE_SWEEP_STATEMENT_TIMEOUT_MS = 30_000;
const ORPHAN_PRUNE_STATEMENT_TIMEOUT_MS = 30_000;

const DUE = [StreamDeliveryStatus.Pending, StreamDeliveryStatus.Retry];

const toModel = (row: TAuditLogStreamOutbox) =>
  StreamDelivery.restore({
    id: String(row.id),
    streamId: row.streamId,
    orgId: row.orgId,
    payload: row.payload as TStreamDeliveryPayload,
    status: row.status as StreamDeliveryStatus,
    attempts: row.attempts
  });

const byDueOrder = (a: TAuditLogStreamOutbox, b: TAuditLogStreamOutbox) =>
  a.nextRetryAt.getTime() - b.nextRetryAt.getTime() || a.id - b.id;

const idsOf = (deliveries: StreamDelivery[]) => deliveries.map((delivery) => delivery.id);

export class StreamDeliveryStore implements TStreamDeliveryStore {
  constructor(private readonly connection: TStoreConnection) {}

  async insertMany(deliveries: TNewStreamDelivery[]): Promise<void> {
    if (deliveries.length === 0) return;
    try {
      const rows = deliveries.map(({ streamId, orgId, payload }) => ({
        streamId,
        orgId,
        // Also holds product event ids (PAM session activity), which dedup the same way.
        auditLogId: payload.id,
        payload: JSON.stringify(payload),
        status: StreamDeliveryStatus.Pending
      }));
      for (const chunk of chunkArray(rows, INSERT_CHUNK_SIZE)) {
        // eslint-disable-next-line no-await-in-loop -- one statement at a time on the caller's connection
        await this.connection.writer()(TableName.AuditLogStreamOutbox).insert(chunk).onConflict().ignore();
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertStreamDeliveries" });
    }
  }

  // One statement, so the row locks last only as long as the UPDATE.
  async claimBatch(streamId: string, limit: number): Promise<StreamDelivery[]> {
    try {
      const writer = this.connection.writer();
      const claimed = (await writer(TableName.AuditLogStreamOutbox)
        .whereIn("id", (qb) => {
          void qb
            .select("id")
            .from(TableName.AuditLogStreamOutbox)
            .where({ streamId })
            .whereIn("status", DUE)
            .andWhere("nextRetryAt", "<=", writer.fn.now())
            .orderBy([
              { column: "nextRetryAt", order: "asc" },
              { column: "id", order: "asc" }
            ])
            .limit(limit)
            .forUpdate()
            .skipLocked();
        })
        .update({ status: StreamDeliveryStatus.Processing, lockedAt: writer.fn.now() })
        .returning("*")) as TAuditLogStreamOutbox[];

      return claimed
        .map((row) => ({ ...row, id: Number(row.id) }))
        .sort(byDueOrder)
        .map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "ClaimStreamDeliveryBatch" });
    }
  }

  // Retries are grouped by attempt count, so each group shares one backoff draw. Attempts and the retry clock are
  // counted in the database.
  async saveOutcomes(deliveries: StreamDelivery[]): Promise<void> {
    const delivered = deliveries.filter((delivery) => delivery.outcome === StreamDeliveryOutcome.Delivered);
    const retried = deliveries.filter((delivery) => delivery.outcome === StreamDeliveryOutcome.Retry);
    const dropped = deliveries.filter((delivery) => delivery.outcome === StreamDeliveryOutcome.Dropped);
    try {
      const writer = this.connection.writer();
      if (delivered.length > 0) {
        await writer(TableName.AuditLogStreamOutbox)
          .whereIn("id", idsOf(delivered))
          .update({ status: StreamDeliveryStatus.Delivered, lockedAt: null });
      }
      for (const group of Object.values(groupBy(retried, (delivery) => String(delivery.attempts)))) {
        // eslint-disable-next-line no-await-in-loop -- one shared connection; writes are serial
        await writer(TableName.AuditLogStreamOutbox)
          .whereIn("id", idsOf(group))
          .update({
            status: StreamDeliveryStatus.Retry,
            attempts: writer.raw('"attempts" + 1'),
            nextRetryAt: writer.raw(`NOW() + (? || ' milliseconds')::INTERVAL`, [group[0].drawRetryDelayMs() ?? 0]),
            lockedAt: null
          });
      }
      if (dropped.length > 0) {
        await writer(TableName.AuditLogStreamOutbox).whereIn("id", idsOf(dropped)).del();
      }
    } catch (error) {
      throw new DatabaseError({ error, name: "SaveStreamDeliveryOutcomes" });
    }
  }

  async lockStaleClaims({ thresholdMs, limit }: { thresholdMs: number; limit: number }): Promise<StreamDelivery[]> {
    try {
      const writer = this.connection.writer();
      await writer.raw(`SET LOCAL statement_timeout = ${STALE_SWEEP_STATEMENT_TIMEOUT_MS}`);
      const rows = (await writer(TableName.AuditLogStreamOutbox)
        .where("status", StreamDeliveryStatus.Processing)
        .andWhereRaw(`"lockedAt" < NOW() - (? || ' milliseconds')::INTERVAL`, [thresholdMs])
        .orderBy("lockedAt", "asc")
        .limit(limit)
        .forUpdate()
        .skipLocked()
        .select("*")) as TAuditLogStreamOutbox[];
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "LockStaleStreamDeliveryClaims" });
    }
  }

  async findStreamsWithOverdueDeliveries(options?: TReadOptions): Promise<TOverdueStream[]> {
    try {
      const reader = this.connection.reader(options);
      return await reader(`${TableName.AuditLogStream} as s`)
        .whereExists((qb) => {
          void qb
            .select(reader.raw("1"))
            .from(`${TableName.AuditLogStreamOutbox} as o`)
            .whereRaw('o."streamId" = s.id')
            .whereIn("o.status", DUE)
            .andWhere("o.nextRetryAt", "<=", reader.fn.now());
        })
        .select<TOverdueStream[]>("s.id as streamId", "s.orgId as orgId", "s.provider as provider");
    } catch (error) {
      throw new DatabaseError({ error, name: "FindStreamsWithOverdueDeliveries" });
    }
  }

  async deleteDeliveredOlderThan({ retentionMs, batchSize }: { retentionMs: number; batchSize: number }) {
    try {
      return await this.connection
        .writer()(TableName.AuditLogStreamOutbox)
        .whereIn("id", (qb) => {
          void qb
            .from(TableName.AuditLogStreamOutbox)
            .select("id")
            .where("status", StreamDeliveryStatus.Delivered)
            .andWhereRaw(`"updatedAt" < NOW() - (? || ' milliseconds')::INTERVAL`, [retentionMs])
            .limit(batchSize);
        })
        .del();
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteDeliveredStreamDeliveries" });
    }
  }

  async deleteOrphanedBatch(batchSize: number): Promise<number> {
    try {
      const writer = this.connection.writer();
      await writer.raw(`SET LOCAL statement_timeout = ${ORPHAN_PRUNE_STATEMENT_TIMEOUT_MS}`);
      return await writer(TableName.AuditLogStreamOutbox)
        .whereIn("id", (qb) => {
          void qb
            .from(`${TableName.AuditLogStreamOutbox} as o`)
            .select("o.id")
            .whereNotExists((streams) => {
              void streams.from(TableName.AuditLogStream).whereRaw(`"${TableName.AuditLogStream}".id = o."streamId"`);
            })
            .limit(batchSize);
        })
        .del();
    } catch (error) {
      throw new DatabaseError({ error, name: "DeleteOrphanedStreamDeliveries" });
    }
  }
}
