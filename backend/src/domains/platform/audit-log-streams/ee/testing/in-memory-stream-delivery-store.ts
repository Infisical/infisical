import type { TStreamEventPayload } from "../../ce/models/stream-event-payload";
import { StreamDelivery, StreamDeliveryOutcome, StreamDeliveryStatus } from "../models/stream-delivery";
import {
  TAuditLogStreamStore,
  TNewStreamDelivery,
  TOverdueStream,
  TStreamDeliveryStore
} from "../services/dependencies";

export type TInMemoryStreamDeliveryRow = {
  id: string;
  streamId: string;
  orgId: string;
  auditLogId: string;
  payload: TStreamEventPayload;
  status: StreamDeliveryStatus;
  attempts: number;
  nextRetryAt: Date;
  lockedAt: Date | null;
  updatedAt: Date;
};

const isDue = (row: TInMemoryStreamDeliveryRow) =>
  StreamDelivery.DUE_STATUSES.includes(row.status) && row.nextRetryAt.getTime() <= Date.now();

const toModel = (row: TInMemoryStreamDeliveryRow) =>
  StreamDelivery.restore({
    id: row.id,
    streamId: row.streamId,
    orgId: row.orgId,
    payload: structuredClone(row.payload),
    attempts: row.attempts
  });

// Reads the clock on every call, like NOW() in Postgres, so a test moves time with fake timers or patch(). Reads the
// streams from the stream store it is given, as the Postgres store reads the stream table.
export class InMemoryStreamDeliveryStore implements TStreamDeliveryStore {
  private rows: TInMemoryStreamDeliveryRow[] = [];

  private nextId = 1;

  constructor(private readonly auditLogStreamStore: TAuditLogStreamStore) {}

  async insertMany(deliveries: TNewStreamDelivery[]): Promise<void> {
    const now = new Date();
    const held = new Set(this.rows.map((row) => `${row.streamId}:${row.auditLogId}`));
    for (const { streamId, orgId, payload } of deliveries) {
      if (!held.has(`${streamId}:${payload.id}`)) {
        held.add(`${streamId}:${payload.id}`);
        this.rows.push({
          id: String(this.nextId),
          streamId,
          orgId,
          auditLogId: payload.id,
          payload: JSON.parse(JSON.stringify(payload)) as TStreamEventPayload,
          status: StreamDeliveryStatus.Pending,
          attempts: 0,
          nextRetryAt: now,
          lockedAt: null,
          updatedAt: now
        });
        this.nextId += 1;
      }
    }
  }

  async claimBatch(streamId: string, limit: number): Promise<StreamDelivery[]> {
    const now = new Date();
    const claimed = this.rows
      .filter((row) => row.streamId === streamId && isDue(row))
      .sort((a, b) => a.nextRetryAt.getTime() - b.nextRetryAt.getTime() || Number(a.id) - Number(b.id))
      .slice(0, limit);
    claimed.forEach((row) =>
      Object.assign(row, { status: StreamDeliveryStatus.Processing, lockedAt: now, updatedAt: now })
    );
    return claimed.map(toModel);
  }

  async saveOutcomes(deliveries: StreamDelivery[]): Promise<void> {
    const now = new Date();
    for (const delivery of deliveries) {
      const row = this.rows.find((candidate) => candidate.id === delivery.id);
      if (row) {
        if (delivery.outcome === StreamDeliveryOutcome.Dropped) {
          this.rows = this.rows.filter((candidate) => candidate !== row);
        } else if (delivery.outcome === StreamDeliveryOutcome.Delivered) {
          Object.assign(row, { status: StreamDeliveryStatus.Delivered, lockedAt: null, updatedAt: now });
        } else if (delivery.outcome === StreamDeliveryOutcome.Retry) {
          Object.assign(row, {
            status: StreamDeliveryStatus.Retry,
            attempts: row.attempts + 1,
            nextRetryAt: new Date(now.getTime() + (delivery.drawRetryDelayMs() ?? 0)),
            lockedAt: null,
            updatedAt: now
          });
        }
      }
    }
  }

  async lockStaleClaims({ thresholdMs, limit }: { thresholdMs: number; limit: number }): Promise<StreamDelivery[]> {
    const cutoff = Date.now() - thresholdMs;
    return this.rows
      .filter((row) => row.status === StreamDeliveryStatus.Processing && (row.lockedAt?.getTime() ?? 0) < cutoff)
      .sort((a, b) => (a.lockedAt?.getTime() ?? 0) - (b.lockedAt?.getTime() ?? 0))
      .slice(0, limit)
      .map(toModel);
  }

  async findStreamsWithOverdueDeliveries(): Promise<TOverdueStream[]> {
    const overdue: TOverdueStream[] = [];
    for (const streamId of new Set(this.rows.filter(isDue).map((row) => row.streamId))) {
      // eslint-disable-next-line no-await-in-loop
      const stream = await this.auditLogStreamStore.findById(streamId);
      if (stream) overdue.push({ streamId, orgId: stream.orgId, provider: stream.provider });
    }
    return overdue;
  }

  async deleteDeliveredOlderThan({ retentionMs, batchSize }: { retentionMs: number; batchSize: number }) {
    const cutoff = Date.now() - retentionMs;
    const expired = this.rows
      .filter((row) => row.status === StreamDeliveryStatus.Delivered && row.updatedAt.getTime() < cutoff)
      .slice(0, batchSize);
    this.rows = this.rows.filter((row) => !expired.includes(row));
    return expired.length;
  }

  async deleteOrphanedBatch(batchSize: number): Promise<number> {
    const orphaned: TInMemoryStreamDeliveryRow[] = [];
    for (const row of this.rows) {
      if (orphaned.length >= batchSize) break;
      // eslint-disable-next-line no-await-in-loop
      if (!(await this.auditLogStreamStore.findById(row.streamId))) orphaned.push(row);
    }
    this.rows = this.rows.filter((row) => !orphaned.includes(row));
    return orphaned.length;
  }

  // Copies, in id order. Change a row through patch().
  all(streamId?: string): TInMemoryStreamDeliveryRow[] {
    return this.rows
      .filter((row) => !streamId || row.streamId === streamId)
      .map((row) => ({ ...row, payload: structuredClone(row.payload) }));
  }

  patch(id: string, values: Partial<TInMemoryStreamDeliveryRow>): void {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (row) Object.assign(row, values);
  }

  snapshot(): unknown {
    return { rows: this.all(), nextId: this.nextId };
  }

  restore(snapshot: unknown): void {
    const { rows, nextId } = snapshot as { rows: TInMemoryStreamDeliveryRow[]; nextId: number };
    this.rows = rows.map((row) => ({ ...row, payload: structuredClone(row.payload) }));
    this.nextId = nextId;
  }
}
