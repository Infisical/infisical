import type { TAuditLogs } from "@app/db/schemas";
import type { TAuditLogDrainBuffer } from "@app/domains/platform/audit-log-core/ce/module";
import { logger } from "@app/lib/logger";

import type { TAuditLogConsumer, TAuditLogIngestionMetrics, TAuditLogWriter } from "../dependencies";
import { toAuditLogRow } from "../helpers/to-row";

const BATCH_SIZE = 10_000;
// Past this the buffer is backing up and Redis' MAXLEN cap risks dropping the oldest entries.
const MAX_ENTRIES_PER_DRAIN = 50_000;

export type TAuditLogIngestionService = {
  // Stores what's in the buffer, hands it to the consumers, then trims it. A failed store or delivery leaves the
  // buffer as it was, so the next drain retries the same batch; both are idempotent on the log id.
  drain(): Promise<void>;
};

export class AuditLogIngestionService implements TAuditLogIngestionService {
  constructor(
    private readonly auditLogDrainBuffer: TAuditLogDrainBuffer,
    private readonly auditLogWriter: TAuditLogWriter,
    private readonly consumers: readonly TAuditLogConsumer[],
    private readonly auditLogIngestionMetrics: TAuditLogIngestionMetrics
  ) {}

  async drain(): Promise<void> {
    // Another pod draining is not an error: the next tick picks up what's left.
    await this.auditLogDrainBuffer.whileHoldingDrainLock(() => this.drainOnce());
  }

  private async drainOnce(): Promise<void> {
    const { entries, lastStreamId } = await this.auditLogDrainBuffer.collect({
      batchSize: BATCH_SIZE,
      maxEntries: MAX_ENTRIES_PER_DRAIN
    });
    if (entries.length === 0 || !lastStreamId) return;
    if (entries.length >= MAX_ENTRIES_PER_DRAIN) {
      logger.warn(
        `audit-log: buffer backlog hit the collection ceiling [collected=${entries.length}] [maxEntries=${MAX_ENTRIES_PER_DRAIN}]; the oldest entries risk being dropped by the Redis MAXLEN cap`
      );
    }

    const rows = this.toRows(entries.map((entry) => entry.data));
    if (rows.length > 0) {
      if (!(await this.store(rows))) return;
      if (!(await this.deliver(rows))) return;
      logger.info(
        { inserted: rows.length, dropped: entries.length - rows.length, backend: this.auditLogWriter.backend },
        "audit-log: batch processed audit logs"
      );
    }
    // Also when every entry was skipped, so they don't pile up.
    await this.auditLogDrainBuffer.trimThrough(lastStreamId);
  }

  // One corrupt entry is skipped, never allowed to sink the batch.
  private toRows(data: string[]): TAuditLogs[] {
    const rows: TAuditLogs[] = [];
    for (const raw of data) {
      try {
        const row = toAuditLogRow(JSON.parse(raw), this.auditLogWriter.backend);
        if (row) rows.push(row);
      } catch (error) {
        logger.error(error, "audit-log: skipping unreadable audit log buffer entry");
      }
    }
    return rows;
  }

  private async store(rows: TAuditLogs[]): Promise<boolean> {
    const startedAt = Date.now();
    try {
      await this.auditLogWriter.insertBatch(rows);
    } catch (error) {
      this.auditLogIngestionMetrics.recordPersisted({
        backend: this.auditLogWriter.backend,
        outcome: "failure",
        seconds: (Date.now() - startedAt) / 1000
      });
      logger.error(
        error,
        `audit-log: failed to store ${rows.length} audit logs [backend=${this.auditLogWriter.backend}]`
      );
      return false;
    }
    this.auditLogIngestionMetrics.recordPersisted({
      backend: this.auditLogWriter.backend,
      outcome: "success",
      seconds: (Date.now() - startedAt) / 1000
    });
    return true;
  }

  private async deliver(rows: TAuditLogs[]): Promise<boolean> {
    for (const consumer of this.consumers) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await consumer.deliver(rows);
      } catch (error) {
        logger.error(
          error,
          `audit-log: consumer failed to take the batch; leaving the buffer untrimmed so it is retried [consumer=${consumer.name}]`
        );
        return false;
      }
    }
    return true;
  }
}
