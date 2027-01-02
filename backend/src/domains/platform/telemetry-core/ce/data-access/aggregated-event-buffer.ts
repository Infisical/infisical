import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { AggregationRange } from "../models/aggregation-range";
import { type AggregationShard, SHARD_MAX_ENTRIES } from "../models/aggregation-shard";
import type { TBufferedTelemetryEvent } from "../models/event-aggregate";
import type { TAggregatedEventBuffer } from "../services/dependencies";

// Outlives the retention window and the gap between runs, so only a shard no run visits expires.
const SHARD_TTL_SECONDS = 2 * 60 * 60;

// Frozen, like AggregationShard.streamKey: pods of the previous release drain the same shards.
const publishingKey = ({ eventType, bucketId }: AggregationShard) =>
  `telemetry-agg-publishing:${eventType}:${bucketId}`;
const refusedRunsKey = ({ eventType, bucketId }: AggregationShard) =>
  `telemetry-agg-publish-attempts:${eventType}:${bucketId}`;

export class AggregatedEventBuffer implements TAggregatedEventBuffer {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async append(shard: AggregationShard, event: TBufferedTelemetryEvent): Promise<void> {
    await this.keyStore.streamAdd(
      shard.streamKey,
      "*",
      { data: JSON.stringify(event) },
      SHARD_MAX_ENTRIES,
      SHARD_TTL_SECONDS
    );
  }

  async readPage(
    shard: AggregationShard,
    { afterId, endId, limit }: { afterId: string | null; endId: string | null; limit: number }
  ) {
    const entries = await this.keyStore.streamRange(
      shard.streamKey,
      afterId ? `(${afterId}` : "-",
      endId ?? "+",
      limit
    );
    return {
      payloads: entries.map(([, fields]): string | undefined => fields[1]),
      lastId: entries.at(-1)?.[0] ?? null
    };
  }

  async trimThrough({ shard, endId }: AggregationRange): Promise<void> {
    await this.keyStore.streamTrim(shard.streamKey, endId, true);
  }

  async dropAppendedBefore(shard: AggregationShard, before: Date): Promise<number> {
    return this.keyStore.streamTrim(shard.streamKey, `${before.getTime()}-0`);
  }

  async countEntries(shard: AggregationShard): Promise<number> {
    return this.keyStore.streamLength(shard.streamKey);
  }

  async refreshExpiry(shard: AggregationShard): Promise<void> {
    await this.keyStore.setExpiry(shard.streamKey, SHARD_TTL_SECONDS);
  }

  async findUnfinishedRange(shard: AggregationShard): Promise<AggregationRange | null> {
    const endId = await this.keyStore.getItemPrimary(publishingKey(shard));
    return endId ? new AggregationRange(shard, endId) : null;
  }

  async markPublishing({ shard, endId }: AggregationRange): Promise<void> {
    await this.keyStore.setItemWithExpiry(publishingKey(shard), SHARD_TTL_SECONDS, endId);
  }

  async clearPublishing({ shard, endId }: AggregationRange): Promise<void> {
    await this.keyStore.deleteItemIfValue(publishingKey(shard), endId);
  }

  async countRefusedRun(shard: AggregationShard): Promise<number> {
    const refusedRuns = await this.keyStore.incrementBy(refusedRunsKey(shard), 1);
    await this.keyStore.setExpiry(refusedRunsKey(shard), SHARD_TTL_SECONDS);
    return refusedRuns;
  }

  async clearRefusedRuns(shard: AggregationShard): Promise<void> {
    await this.keyStore.deleteItem(refusedRunsKey(shard));
  }
}
