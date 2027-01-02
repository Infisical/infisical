import { logger } from "@app/lib/logger";

import type { AggregationShard } from "../../models/aggregation-shard";
import { EventAggregate, type TBufferedTelemetryEvent } from "../../models/event-aggregate";
import type { TAggregatedEventBuffer } from "../dependencies";
import { yieldToEventLoop } from "./yield-to-event-loop";

// A shard holding more than this is drained in several ranges, each published before the next is read.
export const RANGE_MAX_ENTRIES = 50_000;

// Small, like the yield below: they bound how long a drain holds the event loop and what it keeps in memory, and the
// worker runs other jobs too.
const PAGE_SIZE = 1_000;
const MAX_HELD_PAYLOADS = 5_000;
const YIELD_EVERY_PAYLOADS = 500;

export type TFoldedRange = {
  aggregates: EventAggregate[];
  // Entries read, parseable or not.
  collected: number;
  // Events the aggregates hold.
  folded: number;
  lastId: string | null;
};

// Folds a shard page by page, so only the aggregates are kept, never the events.
export class RangeReader {
  constructor(private readonly buffer: TAggregatedEventBuffer) {}

  async read(shard: AggregationShard, endId: string | null): Promise<TFoldedRange> {
    const aggregates = new Map<string, EventAggregate>();
    // Most events repeat an earlier one byte for byte (same actor, same path), so each distinct payload is parsed once.
    const occurrences = new Map<string, number>();
    let collected = 0;
    let folded = 0;
    let lastId: string | null = null;

    while (collected < RANGE_MAX_ENTRIES) {
      const limit = Math.min(PAGE_SIZE, RANGE_MAX_ENTRIES - collected);
      // eslint-disable-next-line no-await-in-loop
      const page = await this.buffer.readPage(shard, { afterId: lastId, endId, limit });
      if (page.payloads.length === 0) break;

      for (const payload of page.payloads) {
        if (payload) occurrences.set(payload, (occurrences.get(payload) ?? 0) + 1);
      }
      collected += page.payloads.length;
      lastId = page.lastId;

      if (occurrences.size >= MAX_HELD_PAYLOADS) {
        // eslint-disable-next-line no-await-in-loop
        folded += await RangeReader.foldPayloads(shard, occurrences, aggregates);
        occurrences.clear();
      }
      if (page.payloads.length < limit) break;
    }
    folded += await RangeReader.foldPayloads(shard, occurrences, aggregates);

    return { aggregates: [...aggregates.values()], collected, folded, lastId };
  }

  private static async foldPayloads(
    { eventType, bucketId }: AggregationShard,
    occurrences: Map<string, number>,
    aggregates: Map<string, EventAggregate>
  ): Promise<number> {
    let folded = 0;
    let sinceYield = 0;
    for (const [payload, count] of occurrences) {
      try {
        const event = JSON.parse(payload) as TBufferedTelemetryEvent;
        const groupKey = EventAggregate.groupKeyOf(eventType, event);
        const aggregate = aggregates.get(groupKey) ?? EventAggregate.startFrom(eventType, event);
        aggregates.set(groupKey, aggregate);
        aggregate.fold(event.properties, count);
        folded += count;
      } catch (error) {
        logger.error(error, `Skipping unparseable telemetry event [event=${eventType} bucket=${bucketId}]`);
      }

      sinceYield += 1;
      if (sinceYield >= YIELD_EVERY_PAYLOADS) {
        sinceYield = 0;
        // eslint-disable-next-line no-await-in-loop
        await yieldToEventLoop();
      }
    }
    return folded;
  }
}
