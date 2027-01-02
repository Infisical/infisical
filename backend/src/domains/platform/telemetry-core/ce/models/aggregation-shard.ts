import crypto from "node:crypto";

import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

const BUCKET_IDS = Array.from({ length: 30 }, (_, i) => `bucket-${i.toString().padStart(2, "0")}`);

// Redis drops a full shard's oldest entries at write time, without reporting it.
export const SHARD_MAX_ENTRIES = 100_000;

// One of the buffers an aggregated event type is split across.
export class AggregationShard {
  private constructor(
    readonly eventType: TelemetryEventType,
    readonly bucketId: string
  ) {}

  // A distinctId always maps to the same bucket; otherwise it would get one aggregated event per shard.
  static forDistinctId(eventType: TelemetryEventType, distinctId: string): AggregationShard {
    const hash = crypto.createHash("sha256").update(distinctId).digest("hex");
    return new AggregationShard(eventType, BUCKET_IDS[parseInt(hash.substring(0, 8), 16) % BUCKET_IDS.length]);
  }

  static allOf(eventType: TelemetryEventType): AggregationShard[] {
    return BUCKET_IDS.map((bucketId) => new AggregationShard(eventType, bucketId));
  }

  // Frozen: pods of the previous release fill and drain the same streams, and published event ids are derived from it.
  get streamKey(): string {
    return `telemetry-agg-stream:${this.eventType}:${this.bucketId}`;
  }
}
