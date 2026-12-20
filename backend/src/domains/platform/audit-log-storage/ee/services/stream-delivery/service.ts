import { randomUUID } from "node:crypto";

import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import type { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { CronJobName } from "@app/lib/cron/cron-job";
import { chunkArray, groupBy } from "@app/lib/fn";
import { logger } from "@app/lib/logger";

import type { TAuditStreamActivityPolicy } from "../../../ce/services/dependencies";
import { AuditLogStream, LogProvider, StreamMode } from "../../models/audit-log-stream";
import { StreamDelivery, StreamDeliveryOutcome } from "../../models/stream-delivery";
import { MAX_ATTEMPTS } from "../../models/stream-delivery-limits";
import type {
  TAuditLogStreamsStores,
  TAuditLogStreamStore,
  TLogStreamCredentials,
  TLogStreamProviderClient,
  TLogStreamProviderClients,
  TStreamCredentialCipher,
  TStreamDeliveryMetrics,
  TStreamDeliveryStore,
  TStreamFlushJob
} from "../dependencies";
import {
  AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
  MAX_DELIVERY_ERROR_LENGTH,
  toDeliveryFailedPayload
} from "../helpers/stream-delivery-events";
import { StreamFlushQueue } from "../helpers/stream-flush-queue";

// Names and schedules are frozen: the previous release registers the same worker and crons. The sweeper runs well
// inside the stale claim threshold, so a stuck worker is recovered within about fifteen minutes.
export const STREAM_FLUSH_WORKER_CONCURRENCY = 5;
export const StreamDeliveryCrons = {
  staleClaimSweeper: { name: CronJobName.AuditLogStreamOutboxStaleClaimSweeper, pattern: "*/5 * * * *" },
  cleanup: { name: CronJobName.AuditLogStreamOutboxCleanup, pattern: "*/15 * * * *" }
};
// Only has to outlive one run and its retries: the hash is keyed per scheduled fire.
export const STREAM_DELIVERY_CRON_RUN_HASH_TTL_S = 60 * 60;

const BATCH_SIZE = 500;
// So one wedged stream can't hold a worker: rows left over are picked up by the next flush.
const MAX_BATCHES_PER_JOB = 10;
// Single mode sends one request per row, so a full claim would be BATCH_SIZE serial requests. They go out in waves
// of this size instead, bounded so a legacy webhook receiver doesn't get BATCH_SIZE connections at once.
const SINGLE_MODE_SEND_CONCURRENCY = 5;

// A flush job's worst-case legitimate hold is MAX_BATCHES_PER_JOB times the provider's batch timeout, about five
// minutes, so a claim older than this can't belong to a live worker.
const STALE_CLAIM_THRESHOLD_MS = 10 * 60_000;
const STALE_SWEEP_BATCH_SIZE = 1_000;
const STALE_SWEEP_MAX_BATCHES = 10;

// Delivered rows are the dedup guard against the same logs fanned out again from an ingestion batch that was not
// trimmed, so they only need to outlive that window (the buffer drains every few seconds). Short, because they are
// the hottest part of the table.
const DELIVERED_RETENTION_MS = 15 * 60_000;
const PRUNE_BATCH_SIZE = 10_000;
const PRUNE_MAX_BATCHES = 100;

const STREAM_CREDENTIALS_DECRYPT_MESSAGE =
  "Could not decrypt this stream's credentials. Check that the organization's KMS key is available, then update the stream's credentials.";

type TStreamCredentials = { from: Buffer; credentials: TLogStreamCredentials; error: Error | null };

type TFailingStream = { streamId: string; orgId: string; provider: string | null };

export type TStreamDeliveryService = {
  // The flush worker: claims the stream's due deliveries, sends them and records the outcome, in bounded batches.
  // Throws when the drain crashes, so the queue records the failed job.
  runFlushJob(job: TStreamFlushJob): Promise<void>;
  // Hands back claims whose worker died, drops those out of attempts, and wakes streams with overdue deliveries.
  sweepStaleClaims(): Promise<void>;
  // Prunes delivered rows past their retention and rows of deleted streams. Never throws: the next run retries.
  runCleanup(): Promise<void>;
};

export class StreamDeliveryService implements TStreamDeliveryService {
  constructor(
    private readonly auditLogStreamStore: TAuditLogStreamStore,
    private readonly streamDeliveryStore: TStreamDeliveryStore,
    private readonly transactionRunner: TTransactionRunner<TAuditLogStreamsStores>,
    private readonly logStreamProviderClients: TLogStreamProviderClients,
    private readonly streamCredentialCipher: TStreamCredentialCipher,
    private readonly auditStreamActivityPolicy: TAuditStreamActivityPolicy,
    private readonly eventEmitterService: TEventEmitterService,
    private readonly streamFlushQueue: StreamFlushQueue,
    private readonly streamDeliveryMetrics: TStreamDeliveryMetrics
  ) {}

  async runFlushJob(job: TStreamFlushJob): Promise<void> {
    try {
      await this.drainStream(job);
    } catch (error) {
      logger.error(
        error,
        `audit-log-stream-outbox: flush worker crashed [provider=${job.provider}] [streamId=${job.streamId}] [orgId=${job.orgId}]`
      );
      throw error;
    }
  }

  async runCleanup(): Promise<void> {
    try {
      await this.pruneDeliveredRows();
    } catch (error) {
      logger.error(error as Error, "audit-log-stream-outbox: cleanup prune failed");
    }
  }

  private async drainStream(job: TStreamFlushJob): Promise<void> {
    const { streamId, provider } = job;
    const client = this.logStreamProviderClients[provider as LogProvider] as TLogStreamProviderClient | undefined;
    if (!client) {
      logger.error(`audit-log-stream-outbox: unknown provider [provider=${provider}] [streamId=${streamId}]`);
      return;
    }

    let credentials: TStreamCredentials | null = null;
    for (let batch = 0; batch < MAX_BATCHES_PER_JOB; batch += 1) {
      // From the primary for every batch, so delivery uses the destination and session activity settings saved
      // together.
      // eslint-disable-next-line no-await-in-loop -- batches are serial on purpose, to stay paced
      const stream = await this.auditLogStreamStore.findById(streamId, { readFrom: ReadFrom.Primary });
      if (!stream) {
        logger.warn(`audit-log-stream-outbox: stream deleted, dropping flush [streamId=${streamId}]`);
        return;
      }
      // eslint-disable-next-line no-await-in-loop -- see above
      credentials = await this.decryptOnce(stream, credentials, job);

      // eslint-disable-next-line no-await-in-loop -- see above
      const claimed = await this.transactionRunner.run(({ stores }) =>
        stores.streamDeliveryStore.claimBatch(streamId, BATCH_SIZE)
      );
      if (claimed.length === 0) return;

      // Stop at the first claim with a failure rather than pile load on a degraded endpoint: backoff on the
      // retried rows decides when they come back.
      // eslint-disable-next-line no-await-in-loop -- see above
      if (await this.deliverClaim({ job, stream, client, credentials, claimed })) return;
    }
  }

  async sweepStaleClaims(): Promise<void> {
    let retried = 0;
    let dropped = 0;
    // Each batch is its own transaction, so a backlog left by a worker outage never holds more than one batch of
    // row locks. Whatever is left past the cap waits for the next sweep.
    for (let batch = 0; batch < STALE_SWEEP_MAX_BATCHES; batch += 1) {
      // eslint-disable-next-line no-await-in-loop -- batches must run serially to stay paced
      const outcome = await this.recoverStaleClaimBatch();
      retried += outcome.retried;
      dropped += outcome.dropped.reduce((total, { count }) => total + count, 0);
      outcome.dropped.forEach(({ streamId, provider, count }) =>
        this.streamDeliveryMetrics.recordDropped({ streamId, provider, count })
      );
      if (outcome.claimed < STALE_SWEEP_BATCH_SIZE) break;
    }

    if (retried > 0 || dropped > 0) {
      logger.warn(
        `audit-log-stream-outbox: recovered stale claims [retried=${retried}] [dropped=${dropped}] [thresholdMs=${STALE_CLAIM_THRESHOLD_MS}]`
      );
    }

    // A drain that stopped on a failure leaves rows nobody wakes once their backoff ends, unless another event
    // arrives for the stream. The job id, the debounce and the claim's SKIP LOCKED keep this from delivering twice.
    const overdue = await this.streamDeliveryStore.findStreamsWithOverdueDeliveries({ readFrom: ReadFrom.Primary });
    if (overdue.length === 0) return;

    const results = await Promise.allSettled(
      overdue.map(({ streamId, orgId, provider }) => this.streamFlushQueue.wake({ streamId, orgId, provider }))
    );
    const woken = results.filter((result) => result.status === "fulfilled" && result.value).length;
    logger.info(`audit-log-stream-outbox: swept overdue streams [overdue=${overdue.length}] [woken=${woken}]`);
  }

  private async pruneDeliveredRows(): Promise<void> {
    let deleted = 0;
    for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch += 1) {
      // eslint-disable-next-line no-await-in-loop -- batches must run serially to stay paced
      const removed = await this.streamDeliveryStore.deleteDeliveredOlderThan({
        retentionMs: DELIVERED_RETENTION_MS,
        batchSize: PRUNE_BATCH_SIZE
      });
      deleted += removed;
      if (removed < PRUNE_BATCH_SIZE) break;
      if (batch === PRUNE_MAX_BATCHES - 1) {
        logger.warn(
          `audit-log-stream-outbox: deleteDeliveredOlderThan hit the batch ceiling [maxBatches=${PRUNE_MAX_BATCHES}] [batchSize=${PRUNE_BATCH_SIZE}] [deleted=${deleted}]; eligible rows remain, cleanup is not keeping up with delivered-row inflow`
        );
      }
    }
    if (deleted > 0) {
      logger.info(
        `audit-log-stream-outbox: pruned delivered rows [deleted=${deleted}] [retentionMs=${DELIVERED_RETENTION_MS}]`
      );
    }

    // A deleted stream's rows have no drain or delivered-row prune left to remove them.
    let orphaned = 0;
    for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch += 1) {
      // eslint-disable-next-line no-await-in-loop -- one short transaction per batch
      const removed = await this.transactionRunner.run(({ stores }) =>
        stores.streamDeliveryStore.deleteOrphanedBatch(PRUNE_BATCH_SIZE)
      );
      orphaned += removed;
      if (removed < PRUNE_BATCH_SIZE) break;
    }
    if (orphaned > 0) {
      logger.info(`audit-log-stream-outbox: pruned rows of deleted streams [deleted=${orphaned}]`);
    }
  }

  // A decrypt failure goes down the same retry, drop and alert path as a failing endpoint. Throwing instead would
  // leave the rows unclaimed, so they would never use up their attempts and nobody would be told.
  private async decryptOnce(
    stream: AuditLogStream,
    previous: TStreamCredentials | null,
    { streamId, orgId, provider }: TStreamFlushJob
  ): Promise<TStreamCredentials> {
    if (previous?.from.equals(stream.encryptedCredentials)) return previous;
    try {
      const credentials = await this.streamCredentialCipher.decrypt(stream.orgId, stream.encryptedCredentials);
      return { from: stream.encryptedCredentials, credentials, error: null };
    } catch (error) {
      // The message reaches the alert and the stream's lastDeliveryError, so the KMS detail stays in the log.
      logger.error(
        error,
        `audit-log-stream-outbox: failed to decrypt stream credentials [streamId=${streamId}] [orgId=${orgId}] [provider=${provider}]`
      );
      return {
        from: stream.encryptedCredentials,
        credentials: {},
        error: new Error(STREAM_CREDENTIALS_DECRYPT_MESSAGE)
      };
    }
  }

  // Answers whether any chunk failed.
  private async deliverClaim({
    job,
    stream,
    client,
    credentials,
    claimed
  }: {
    job: TStreamFlushJob;
    stream: AuditLogStream;
    client: TLogStreamProviderClient;
    credentials: TStreamCredentials;
    claimed: StreamDelivery[];
  }): Promise<boolean> {
    const { streamId, orgId, provider } = job;
    const isSingleMode = stream.streamMode === StreamMode.Single;

    // The stream's current option applies, since once session activity is turned off anyone with stream access can
    // repoint the stream. A withheld event counts as delivered.
    const deliverable: StreamDelivery[] = [];
    for (const delivery of claimed) {
      if (this.auditStreamActivityPolicy.isActivityEvent(delivery.payload)) {
        const prepared = this.auditStreamActivityPolicy.prepareForDelivery(
          delivery.payload,
          stream.filters.sessionActivity
        );
        if (prepared) {
          delivery.deliverAs(prepared);
          deliverable.push(delivery);
        } else {
          delivery.markDelivered();
        }
      } else {
        deliverable.push(delivery);
      }
    }

    const chunks = isSingleMode
      ? deliverable.map((delivery) => [delivery])
      : StreamDelivery.chunkByBatchLimit(deliverable, client.batchLimit);
    for (const wave of chunkArray(chunks, isSingleMode ? SINGLE_MODE_SEND_CONCURRENCY : 1)) {
      // eslint-disable-next-line no-await-in-loop -- waves are serial on purpose, to bound concurrent requests
      const results = await Promise.allSettled(
        wave.map((chunk) => this.sendChunk({ client, provider, credentials, isSingleMode, chunk }))
      );
      results.forEach((result, index) => {
        const chunk = wave[index];
        if (result.status === "fulfilled") {
          chunk.forEach((delivery) => delivery.markDelivered());
          return;
        }
        const error = result.reason as Error | undefined;
        const errorMessage = error?.message ?? "Unknown error";
        logger.warn(
          { errorType: error?.name ?? "UnknownError" },
          `audit-log-stream-outbox: batch delivery failed [streamId=${streamId}] [orgId=${orgId}] [provider=${provider}] [chunkSize=${chunk.length}]: ${errorMessage}`
        );
        chunk.forEach((delivery) => delivery.recordFailedAttempt(errorMessage));
      });
    }
    const sent = deliverable.filter((delivery) => delivery.outcome === StreamDeliveryOutcome.Delivered).length;
    const failed = deliverable.length - sent;

    const dropped = claimed.filter((delivery) => delivery.outcome === StreamDeliveryOutcome.Dropped);
    if (dropped.length > 0) {
      // There is no dead letter queue, so this log and the metric are all that is left of a dropped event.
      for (const [errorMessage, rows] of Object.entries(groupBy(dropped, (delivery) => delivery.lastError ?? ""))) {
        logger.error(
          `audit-log-stream-outbox: dropping events after exhausting retries [streamId=${streamId}] [orgId=${orgId}] [provider=${provider}] [count=${rows.length}] [maxAttempts=${MAX_ATTEMPTS}]: ${errorMessage}`
        );
      }
      this.streamDeliveryMetrics.recordDropped({ streamId, provider, count: dropped.length });
    }

    await this.transactionRunner.run(async ({ stores, tx }) => {
      await stores.streamDeliveryStore.saveOutcomes(claimed);
      if (dropped.length > 0) {
        this.flagFailingAfterCommit(tx, { streamId, orgId, provider }, dropped);
      } else if (failed === 0 && sent > 0) {
        // On every clean batch rather than only when the stream was read as failing, so a missed clear can't
        // silence the next outage.
        await stores.auditLogStreamStore.clearFailing(streamId);
      }
    });
    return failed > 0;
  }

  private async sendChunk({
    client,
    provider,
    credentials,
    isSingleMode,
    chunk
  }: {
    client: TLogStreamProviderClient;
    provider: string;
    credentials: TStreamCredentials;
    isSingleMode: boolean;
    chunk: StreamDelivery[];
  }): Promise<void> {
    const startedAt = Date.now();
    try {
      if (credentials.error) throw credentials.error;
      if (isSingleMode) {
        if (!client.sendOne) throw new Error(`provider '${provider}' does not support single stream mode`);
        await client.sendOne(credentials.credentials, chunk[0].outgoingPayload);
      } else {
        await client.sendBatch(
          credentials.credentials,
          chunk.map((delivery) => delivery.outgoingPayload)
        );
      }
    } catch (error) {
      this.streamDeliveryMetrics.recordDelivery({
        provider,
        outcome: "failure",
        seconds: (Date.now() - startedAt) / 1000
      });
      throw error;
    }
    this.streamDeliveryMetrics.recordDelivery({
      provider,
      outcome: "success",
      seconds: (Date.now() - startedAt) / 1000
    });
  }

  private recoverStaleClaimBatch(): Promise<{
    claimed: number;
    retried: number;
    dropped: (TFailingStream & { count: number })[];
  }> {
    return this.transactionRunner.run(async ({ stores, tx }) => {
      const stale = await stores.streamDeliveryStore.lockStaleClaims({
        thresholdMs: STALE_CLAIM_THRESHOLD_MS,
        limit: STALE_SWEEP_BATCH_SIZE
      });
      stale.forEach((delivery) => delivery.expireClaim());
      await stores.streamDeliveryStore.saveOutcomes(stale);

      const droppedDeliveries = stale.filter((delivery) => delivery.outcome === StreamDeliveryOutcome.Dropped);
      const byStream = groupBy(droppedDeliveries, (delivery) => delivery.streamId);
      // Null for a stream already deleted, one of the reasons a claim goes stale; flagging it then matches no row.
      const streams = await stores.auditLogStreamStore.findManyByIds(Object.keys(byStream));
      const providerById = new Map(streams.map((stream) => [stream.id, stream.provider]));
      const dropped = Object.entries(byStream).map(([streamId, streamDrops]) => {
        const failing = { streamId, orgId: streamDrops[0].orgId, provider: providerById.get(streamId) ?? null };
        this.flagFailingAfterCommit(tx, failing, streamDrops);
        return { ...failing, count: streamDrops.length };
      });
      return { claimed: stale.length, retried: stale.length - droppedDeliveries.length, dropped };
    });
  }

  // After the commit, in a transaction of its own, so a failed flag or alert never rolls back the drop. Only the
  // healthy to failing edge emits, so a stream that stays down does not alert again on every drop; the flag and the
  // event commit together, so a failure leaves the stream healthy and the next drop tries again.
  private flagFailingAfterCommit(
    tx: TTransaction,
    { streamId, orgId, provider }: TFailingStream,
    dropped: StreamDelivery[]
  ): void {
    const errorMessage = (dropped[0].lastError ?? "").slice(0, MAX_DELIVERY_ERROR_LENGTH);
    tx.afterCommit(async () => {
      try {
        await this.transactionRunner.run(async ({ stores, tx: flagTx }) => {
          const failingSince = await stores.auditLogStreamStore.markFailing({ streamId, errorMessage });
          if (!failingSince) return;
          await this.eventEmitterService.within(flagTx).emit([
            {
              id: randomUUID(),
              type: AUDIT_LOG_STREAM_DELIVERY_FAILED_EVENT,
              data: toDeliveryFailedPayload({
                orgId,
                streamId,
                provider,
                errorMessage,
                droppedCount: dropped.length,
                failingSince
              })
            }
          ]);
        });
      } catch (error) {
        logger.error(
          error,
          `audit-log-stream-outbox: failed to flag stream as failing, no alert was sent [streamId=${streamId}] [orgId=${orgId}] [provider=${provider}]`
        );
      }
    });
  }
}
