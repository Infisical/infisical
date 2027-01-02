/* eslint-disable max-classes-per-file */
import { DependencyTimeoutError, ExternalSystemError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import type { AggregationRange } from "../../models/aggregation-range";
import type { AggregationRun } from "../../models/aggregation-run";
import type { EventAggregate } from "../../models/event-aggregate";
import type { TProductAnalyticsClient, TProductAnalyticsClientFactory } from "../dependencies";
import type { TGroupPropertiesService } from "../group-properties/service";
import type { InstanceIdResolver } from "./instance-id-resolver";
import { yieldToEventLoop } from "./yield-to-event-loop";

const YIELD_EVERY_EVENTS = 500;

// PostHog discards an event over 1 MB and still answers 200.
const EVENT_SIZE_WARN_BYTES = 512 * 1024;

export class RangeRefusedError extends ExternalSystemError {
  readonly isPermanent: boolean;

  constructor(cause: unknown, isPermanent: boolean) {
    super({
      message: `PostHog did not accept a batch from this range: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause
    });
    this.isPermanent = isPermanent;
  }
}

export class RangeTimedOutError extends DependencyTimeoutError {
  constructor() {
    super({ message: "PostHog did not confirm the upload before the run had to stop" });
  }
}

export class RangePublisher {
  constructor(
    private readonly clientFactory: TProductAnalyticsClientFactory,
    private readonly groupPropertiesService: TGroupPropertiesService,
    private readonly instanceIdResolver: InstanceIdResolver
  ) {}

  // Resolves once PostHog has accepted every event of the range.
  async publish(range: AggregationRange, aggregates: EventAggregate[], run: AggregationRun): Promise<void> {
    const client = this.clientFactory.createForRange();
    const refusals: unknown[] = [];
    // The client also sends by itself once a batch is queued, and only logs one that is refused there. flush() then
    // finds nothing left and resolves, so this event is the only sign of it.
    const stopListening = client.onError((error) => refusals.push(error));
    try {
      await this.capture(client, range, aggregates, run);
      try {
        await RangePublisher.flushBefore(client, run.flushBy);
      } catch (error) {
        if (error instanceof RangeTimedOutError && refusals.length === 0) throw error;
        refusals.push(error);
      }
    } finally {
      stopListening();
    }
    if (refusals.length > 0) {
      throw new RangeRefusedError(
        refusals[0],
        refusals.every((error) => client.isPermanentRefusal(error))
      );
    }
  }

  private async capture(
    client: TProductAnalyticsClient,
    range: AggregationRange,
    aggregates: EventAggregate[],
    run: AggregationRun
  ): Promise<void> {
    if (aggregates.length === 0) return;
    const instanceId = await this.instanceIdResolver.resolve();
    let sinceYield = 0;

    for (const aggregate of aggregates) {
      const { distinctId, organizationId, organizationName } = aggregate;
      if (organizationId && run.claimGroupRefresh(organizationId)) {
        // eslint-disable-next-line no-await-in-loop
        await this.groupPropertiesService.refreshHourly(client, { organizationId, organizationName, distinctId });
      }

      const properties = aggregate.toProperties({ instanceId });
      const bytes = Buffer.byteLength(JSON.stringify(properties));
      if (bytes >= EVENT_SIZE_WARN_BYTES) {
        logger.warn(
          `Product analytics aggregated event for ${range.shard.eventType} is ${bytes} bytes [distinctId=${distinctId}] [events=${aggregate.count}]: PostHog discards events over 1 MB without reporting an error`
        );
      }

      client.capture({
        event: aggregate.publishedEventName,
        distinctId,
        properties,
        uuid: aggregate.idWithin(range),
        timestamp: range.endedAt,
        ...(organizationId ? { organizationId } : {})
      });

      sinceYield += 1;
      if (sinceYield >= YIELD_EVERY_EVENTS) {
        sinceYield = 0;
        // eslint-disable-next-line no-await-in-loop
        await yieldToEventLoop();
      }
    }
  }

  private static async flushBefore(client: TProductAnalyticsClient, flushBy: number): Promise<void> {
    if (!Number.isFinite(flushBy)) {
      await client.flush();
      return;
    }

    const flushed = client.flush();
    // The client keeps sending after we stop waiting. Publishing the range again repeats the same event ids.
    flushed.catch(() => {});

    let timer: NodeJS.Timeout | undefined;
    const ranOutOfTime = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RangeTimedOutError()), Math.max(flushBy - Date.now(), 0));
    });
    try {
      await Promise.race([flushed, ranOutOfTime]);
    } finally {
      clearTimeout(timer);
    }
  }
}
