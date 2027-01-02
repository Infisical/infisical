import { logger } from "@app/lib/logger";

import { AggregationRange } from "../../models/aggregation-range";
import { AggregationRun, type TRefusedRange } from "../../models/aggregation-run";
import { AggregationShard, SHARD_MAX_ENTRIES } from "../../models/aggregation-shard";
import type { TTelemetryEvent } from "../../models/catalog";
import { AGGREGATED_EVENT_TYPES } from "../../models/event-aggregate";
import type { TAggregatedEventBuffer, TProductAnalyticsMetrics } from "../dependencies";
import { type RangePublisher, RangeRefusedError, RangeTimedOutError } from "../helpers/range-publisher";
import { RANGE_MAX_ENTRIES, type RangeReader } from "../helpers/range-reader";

// How long a PostHog outage can last before events are lost, paid for in Redis memory while it lasts.
const RETENTION_MS = 60 * 60 * 1000;

// Uploads are most of a run, and each client sends one request at a time.
const SHARD_CONCURRENCY = 4;

// Runs that may refuse a range before it is dropped to unblock its shard. See AggregationRun.rejectedAsInvalid.
const MAX_REFUSED_RUNS = 5;

export type TEventAggregationService = {
  // Publishes every buffered event, rolled up per actor and org. Starts nothing new after deadlineAt, and rejects when
  // PostHog did not take a range, so the cron retries.
  publishBufferedEvents(input?: { deadlineAt?: number }): Promise<void>;
};

type TEventType = TTelemetryEvent["event"];

type TRangeOutcome = { published: number; hasMore: boolean };

export class EventAggregationService implements TEventAggregationService {
  constructor(
    private readonly isEnabled: boolean,
    private readonly buffer: TAggregatedEventBuffer,
    private readonly rangeReader: RangeReader,
    private readonly rangePublisher: RangePublisher,
    private readonly metrics: TProductAnalyticsMetrics
  ) {}

  async publishBufferedEvents({ deadlineAt }: { deadlineAt?: number } = {}): Promise<void> {
    if (!this.isEnabled) return;
    const run = AggregationRun.create({ deadlineAt });

    for (const eventType of AGGREGATED_EVENT_TYPES) {
      // eslint-disable-next-line no-await-in-loop
      await this.processEventType(eventType, run);
    }

    for (const refused of run.rejectedAsInvalid()) {
      // eslint-disable-next-line no-await-in-loop
      await this.countRefusedRun(refused);
    }

    run.assertPublished();
    if (run.shardsLeftUndrained > 0) {
      logger.warn(
        `Product analytics aggregation ran out of time and left ${run.shardsLeftUndrained} shards for the next run`
      );
    }
  }

  private async processEventType(eventType: TEventType, run: AggregationRun): Promise<void> {
    logger.info(`Starting bucket processing for ${eventType}`);
    const shards = AggregationShard.allOf(eventType);
    let published = 0;
    let expired = 0;

    for (let i = 0; i < shards.length; i += SHARD_CONCURRENCY) {
      // eslint-disable-next-line no-await-in-loop
      const results = await Promise.all(
        shards.slice(i, i + SHARD_CONCURRENCY).map((shard) => this.processShard(shard, run))
      );
      published += results.reduce((sum, result) => sum + result.published, 0);
      expired += results.reduce((sum, result) => sum + result.expired, 0);
    }

    logger.info(`Completed processing ${published} total events for ${eventType}`);
    if (expired > 0) {
      logger.warn(
        `Product analytics aggregation dropped ${expired} events for ${eventType} that aged past the ${
          RETENTION_MS / 60_000
        }-minute retention window before they could be published`
      );
    }
  }

  // Aging out comes first and has its own error scope, so a shard that can't be published still sheds old entries.
  private async processShard(shard: AggregationShard, run: AggregationRun) {
    await this.refreshExpiry(shard);
    const expired = await this.dropExpired(shard);
    const { published, stoppedEarly } = await this.drainShard(shard, run);
    await this.warnIfFull(shard, { published, stoppedEarly });
    return { published, expired };
  }

  private async refreshExpiry(shard: AggregationShard): Promise<void> {
    try {
      await this.buffer.refreshExpiry(shard);
    } catch (error) {
      logger.error(error, `Failed to refresh key expiry on bucket ${shard.bucketId} for ${shard.eventType}`);
    }
  }

  private async dropExpired(shard: AggregationShard): Promise<number> {
    try {
      const expired = await this.buffer.dropAppendedBefore(shard, new Date(Date.now() - RETENTION_MS));
      this.metrics.recordDropped({ eventType: shard.eventType, reason: "retention", count: expired });
      return expired;
    } catch (error) {
      logger.error(error, `Failed to apply retention trim to bucket ${shard.bucketId} for ${shard.eventType}`);
      return 0;
    }
  }

  private async drainShard(shard: AggregationShard, run: AggregationRun) {
    let published = 0;
    try {
      let hasMore = true;
      while (hasMore) {
        if (!run.canStartRange(Date.now())) {
          run.recordUndrainedShard();
          return { published, stoppedEarly: true };
        }
        // eslint-disable-next-line no-await-in-loop
        const outcome = await this.drainRange(shard, run);
        published += outcome.published;
        hasMore = outcome.hasMore;
      }
      return { published, stoppedEarly: false };
    } catch (error) {
      if (error instanceof RangeTimedOutError) run.recordTimedOut();
      logger.error(error, `Failed to process bucket ${shard.bucketId} for ${shard.eventType}`);
      return { published, stoppedEarly: true };
    }
  }

  // The range is recorded before it is published and cleared after the trim, so if a run dies in between, the next one
  // publishes exactly that range again, under the same event ids.
  private async drainRange(shard: AggregationShard, run: AggregationRun): Promise<TRangeOutcome> {
    const unfinished = await this.buffer.findUnfinishedRange(shard);
    const { aggregates, collected, folded, lastId } = await this.rangeReader.read(shard, unfinished?.endId ?? null);
    this.reportRead(shard, { collected, folded });

    if (!lastId) return this.finishEmptyRead(shard, unfinished);

    const range = unfinished ?? new AggregationRange(shard, lastId);
    if (!unfinished) await this.buffer.markPublishing(range);

    try {
      await this.rangePublisher.publish(range, aggregates, run);
    } catch (error) {
      if (error instanceof RangeRefusedError) {
        EventAggregationService.recordRefusal(run, { range, eventCount: collected, isPermanent: error.isPermanent });
      }
      throw error;
    }

    await this.buffer.trimThrough(range);
    await this.buffer.clearPublishing(range);
    if (unfinished) await this.buffer.clearRefusedRuns(shard);
    run.recordDelivered();

    this.metrics.recordPublished({ eventType: shard.eventType, count: folded });
    await this.reportBacklog(shard);
    logger.info(`Processed ${folded} events from bucket ${shard.bucketId} for ${shard.eventType}`);
    return { published: folded, hasMore: Boolean(unfinished) || collected >= RANGE_MAX_ENTRIES };
  }

  private async finishEmptyRead(shard: AggregationShard, unfinished: AggregationRange | null): Promise<TRangeOutcome> {
    if (!unfinished) {
      this.metrics.recordBacklog({ eventType: shard.eventType, backlog: 0 });
      return { published: 0, hasMore: false };
    }
    // Its entries were trimmed already; what came after them is still to be drained.
    await this.buffer.clearPublishing(unfinished);
    await this.buffer.clearRefusedRuns(shard);
    return { published: 0, hasMore: true };
  }

  private reportRead(
    { eventType, bucketId }: AggregationShard,
    { collected, folded }: { collected: number; folded: number }
  ): void {
    if (collected >= RANGE_MAX_ENTRIES) {
      logger.warn(
        `Product analytics aggregation hit the collection ceiling for bucket ${bucketId} of ${eventType} [collected=${collected}] [ceiling=${RANGE_MAX_ENTRIES}] [maxLen=${SHARD_MAX_ENTRIES}]: the shard is backing up; the run keeps draining it while it has time, and what is left is dropped once it ages past the retention window or the stream hits its MAXLEN cap`
      );
    }
    this.metrics.recordDropped({ eventType, reason: "unparseable", count: collected - folded });
  }

  private async reportBacklog(shard: AggregationShard): Promise<void> {
    if (!this.metrics.isExported()) return;
    try {
      this.metrics.recordBacklog({
        eventType: shard.eventType,
        backlog: await this.buffer.countEntries(shard)
      });
    } catch (error) {
      logger.error(error, `Failed to measure backlog on bucket ${shard.bucketId} for ${shard.eventType}`);
    }
  }

  private static recordRefusal(run: AggregationRun, refused: TRefusedRange): void {
    if (run.recordRefused(refused)) {
      logger.warn(
        "Product analytics aggregation stopped starting new shards after PostHog refused several in a row with none accepted in between"
      );
    }
  }

  // Only a shard that hit the ceiling or wasn't drained can have been full, so only those pay for the count.
  private async warnIfFull(
    shard: AggregationShard,
    { published, stoppedEarly }: { published: number; stoppedEarly: boolean }
  ): Promise<void> {
    let held = published;
    if (held < SHARD_MAX_ENTRIES && (stoppedEarly || published >= RANGE_MAX_ENTRIES)) {
      try {
        held += await this.buffer.countEntries(shard);
      } catch (error) {
        logger.error(error, `Failed to measure bucket ${shard.bucketId} for ${shard.eventType}`);
      }
    }
    if (held >= SHARD_MAX_ENTRIES) {
      logger.warn(
        `Product analytics shard ${shard.bucketId} of ${shard.eventType} held ${held} events, at its ${SHARD_MAX_ENTRIES} entry cap: older events were likely dropped before they could be published`
      );
    }
  }

  // Drops the range in the run whose own attempt reached the limit, never without trying it once more.
  private async countRefusedRun({ range, eventCount }: TRefusedRange): Promise<void> {
    const { shard } = range;
    try {
      const refusedRuns = await this.buffer.countRefusedRun(shard);
      if (refusedRuns < MAX_REFUSED_RUNS) return;

      await this.buffer.trimThrough(range);
      await this.buffer.clearPublishing(range);
      await this.buffer.clearRefusedRuns(shard);
      this.metrics.recordDropped({ eventType: shard.eventType, reason: "rejected", count: eventCount });
      logger.error(
        `Product analytics aggregation dropped ${eventCount} events from bucket ${shard.bucketId} for ${shard.eventType} [rangeEnd=${range.endId}] [refusedRuns=${refusedRuns}]: PostHog rejected them as invalid in every run that published other shards, so they were removed to let the shard drain`
      );
    } catch (error) {
      logger.error(error, `Failed to count a refused range on bucket ${shard.bucketId} for ${shard.eventType}`);
    }
  }
}
