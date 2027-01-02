import type { AggregationShard } from "./aggregation-shard";

// The stretch of a shard published in one go, up to and including endId.
export class AggregationRange {
  constructor(
    readonly shard: AggregationShard,
    readonly endId: string
  ) {}

  // Identical whenever the range is published again, so PostHog drops the repeats.
  get publicationKey(): string {
    return `${this.shard.streamKey}|${this.endId}`;
  }

  // Entry ids start with the time they were appended. PostHog only drops a repeat that falls on the same UTC day.
  get endedAt(): Date {
    return new Date(Number(this.endId.split("-")[0]));
  }
}
