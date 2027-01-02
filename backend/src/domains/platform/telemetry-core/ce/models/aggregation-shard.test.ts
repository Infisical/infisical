import { describe, expect, test } from "vitest";

import { TelemetryEventType } from "@app/domains/lib/telemetry";

import { AggregationRange } from "./aggregation-range";
import { AggregationShard } from "./aggregation-shard";
import { EventAggregate } from "./event-aggregate";

const pulled = { distinctId: "user-1", event: "secrets pulled", organizationId: "org-1", properties: {} };

// Pods of the previous release write and drain the same streams during a rolling deploy, and PostHog drops a range sent
// twice only by its event ids. So these exact values can't change.
describe("AggregationShard.forDistinctId", () => {
  test("should keep the stream key a distinctId has always had", () => {
    // Action
    const shard = AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1");

    // Assert
    expect(shard.streamKey).toBe("telemetry-agg-stream:secrets pulled:bucket-22");
  });
});

describe("EventAggregate.idWithin", () => {
  test("should keep the event id a range has always had", () => {
    // Setup
    const shard = AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1");
    const aggregate = EventAggregate.startFrom(TelemetryEventType.SecretPulled, pulled);

    // Action
    const id = aggregate.idWithin(new AggregationRange(shard, "1767225600000-0"));

    // Assert
    expect(id).toBe("4179d9c2-d049-5c76-a03a-95a7cadc1f46");
  });
});
