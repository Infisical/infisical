import { beforeEach, describe, expect, test, vi } from "vitest";

import { TelemetryEventType } from "@app/domains/lib/telemetry";

const loggerMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock("@app/lib/logger", () => ({
  logger: loggerMock
}));

const errorListeners = new Set<(error: unknown) => void>();

const postHogClient = {
  capture: vi.fn(),
  groupIdentify: vi.fn(),
  identify: vi.fn(),
  flush: vi.fn(async () => undefined),
  on: vi.fn((event: string, listener: (error: unknown) => void) => {
    if (event !== "error") return () => undefined;
    errorListeners.add(listener);
    return () => {
      errorListeners.delete(listener);
    };
  }),
  shutdown: vi.fn(async () => undefined)
};

const emitClientError = (error: unknown) => errorListeners.forEach((listener) => listener(error));

vi.mock("posthog-node", () => ({
  PostHog: vi.fn(function MockPostHog() {
    return postHogClient;
  })
}));

// The drain's health signals: what it published, what it lost, and what it left behind. Spied here
// because a limit (MAXLEN, collect ceiling, retention window) can only be tuned against them.
const metrics = vi.hoisted(() => ({
  recordProductAnalyticsPublishedMetric: vi.fn(),
  recordProductAnalyticsDroppedMetric: vi.fn(),
  recordProductAnalyticsBacklogMetric: vi.fn(),
  isTelemetryEnabled: vi.fn(() => true)
}));

vi.mock("@app/lib/telemetry/metrics", () => ({
  ...metrics,
  ProductAnalyticsDropReason: { Retention: "retention", Unparseable: "unparseable", Rejected: "rejected" }
}));

// eslint-disable-next-line import/first
import { PostHog } from "posthog-node";

// eslint-disable-next-line import/first
import { AggregationShard } from "../../models/aggregation-shard";
// eslint-disable-next-line import/first
import { AGGREGATED_EVENT_TYPES } from "../../models/event-aggregate";
// eslint-disable-next-line import/first
import { buildTelemetryCore } from "../../testing/build-telemetry-core";

const RETENTION_MS = 60 * 60 * 1000;
const COLLECT_CEILING = 50_000;
const MAX_ENTRIES = 100_000;
const PAGE_SIZE = 1_000;
const BUCKET_CONCURRENCY = 4;
const KEY_TTL_SECONDS = 2 * 60 * 60;
const BUCKET_COUNT = 30;
const SHARD_COUNT = AGGREGATED_EVENT_TYPES.length * BUCKET_COUNT;

type TStreamEntry = [string, string[]];

const compareStreamIds = (a: string, b: string) => {
  const [aMs, aSeq] = a.split("-").map(Number);
  const [bMs, bSeq] = b.split("-").map(Number);
  return aMs - bMs || aSeq - bSeq;
};

const FIRST_SHARD = `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:bucket-00`;
const publishingKeyOf = (streamKey: string) => streamKey.replace("telemetry-agg-stream:", "telemetry-agg-publishing:");
const attemptsKeyOf = (streamKey: string) =>
  streamKey.replace("telemetry-agg-stream:", "telemetry-agg-publish-attempts:");
const LATER_SHARD = `telemetry-agg-stream:${TelemetryEventType.MachineIdentityLogin}:bucket-07`;

// The drain trim passes `inclusive`; the retention trim that runs on every shard does not.
// The SDK's PostHogFetchHttpError exposes the response status this way.
const httpError = (status: number) =>
  Object.assign(new Error(`HTTP error while fetching PostHog: status=${status}`), { status });
const TELEMETRY_RANGE_MAX_REFUSED_RUNS = 5;

const drainTrims = (keyStore: { streamTrim: { mock: { calls: unknown[][] } } }) =>
  keyStore.streamTrim.mock.calls.filter((call) => call[2] === true);

const retentionTrims = (keyStore: { streamTrim: { mock: { calls: unknown[][] } } }) =>
  keyStore.streamTrim.mock.calls.filter((call) => call[2] === undefined) as [string, string][];

const pulledEvent = (overrides: Record<string, unknown> = {}) => ({
  distinctId: "user-1",
  event: TelemetryEventType.SecretPulled,
  properties: { numberOfSecrets: 3, environment: "prod" },
  organizationId: "org-1",
  ...overrides
});

const createHarness = () => {
  const streams = new Map<string, TStreamEntry[]>();
  const items = new Map<string, string>();
  const keyStore = {
    incrementBy: vi.fn<(key: string, value: number) => Promise<number>>(async (key, value) => {
      const next = Number(items.get(key) ?? 0) + value;
      items.set(key, String(next));
      return next;
    }),
    deleteItem: vi.fn<(key: string) => Promise<number>>(async (key) => (items.delete(key) ? 1 : 0)),
    setItemWithExpiryNX: vi.fn<() => Promise<"OK" | null>>(async () => null),
    setExpiry: vi.fn<(key: string, expiryInSeconds: number) => Promise<number>>(async () => 1),
    streamAdd: vi.fn<
      (
        key: string,
        id: string,
        fieldValue: Record<string, string>,
        maxLen?: number,
        expiryInSeconds?: number
      ) => Promise<string | null>
    >(async () => "1-0"),
    getItemPrimary: vi.fn<(key: string) => Promise<string | null>>(async (key) => items.get(key) ?? null),
    setItemWithExpiry: vi.fn<(key: string, expiryInSeconds: number, value: string) => Promise<"OK">>(
      async (key, _expiryInSeconds, value) => {
        items.set(key, value);
        return "OK";
      }
    ),
    deleteItemIfValue: vi.fn<(key: string, value: string) => Promise<boolean>>(
      async (key, value) => items.get(key) === value && items.delete(key)
    ),
    streamRange: vi.fn<(key: string, start: string, end: string, count?: number) => Promise<TStreamEntry[]>>(
      async (key, start, end, count) => {
        const isExclusive = start.startsWith("(");
        const startId = isExclusive ? start.slice(1) : start;
        const entries = (streams.get(key) ?? []).filter(([id]) => {
          const isAfterStart = start === "-" || compareStreamIds(id, startId) >= (isExclusive ? 1 : 0);
          return isAfterStart && (end === "+" || compareStreamIds(id, end) <= 0);
        });
        return count ? entries.slice(0, count) : entries;
      }
    ),
    streamTrim: vi.fn<(key: string, minId: string, inclusive?: boolean) => Promise<number>>(
      async (key, minId, inclusive) => {
        const entries = streams.get(key) ?? [];
        const kept = entries.filter(([id]) => compareStreamIds(id, minId) >= (inclusive ? 1 : 0));
        streams.set(key, kept);
        return entries.length - kept.length;
      }
    ),
    streamLength: vi.fn<(key: string) => Promise<number>>(async (key) => streams.get(key)?.length ?? 0)
  };

  // Ids are current timestamps so the retention trim leaves them alone. Returns the last id.
  const seed = (key: string, payloads: (Record<string, unknown> | string)[]) => {
    const existing = streams.get(key) ?? [];
    const timestamp = Date.now();
    const entries = payloads.map(
      (payload, i) =>
        [
          `${timestamp}-${existing.length + i}`,
          ["data", typeof payload === "string" ? payload : JSON.stringify(payload)]
        ] as TStreamEntry
    );
    streams.set(key, [...existing, ...entries]);
    return entries[entries.length - 1][0];
  };

  const { module } = buildTelemetryCore({ keyStore: keyStore as never });
  const { telemetryService, eventAggregationService } = module;

  return { keyStore, telemetryService, eventAggregationService, seed, streams, items };
};

const captured = () => postHogClient.capture.mock.calls.map(([arg]) => arg as Record<string, unknown>);

describe("EventAggregationService.publishBufferedEvents", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    metrics.isTelemetryEnabled.mockReturnValue(true);
    postHogClient.flush.mockReset();
    postHogClient.flush.mockImplementation(async () => undefined);
    errorListeners.clear();
  });

  test("should append an aggregated event to its shard stream instead of a per-event key", async () => {
    // Setup
    const { keyStore, telemetryService } = createHarness();

    // Action
    await telemetryService.record(pulledEvent() as never);

    // Assert
    expect(keyStore.streamAdd).toHaveBeenCalledTimes(1);
    const [key, id, fields, maxLen, expiryInSeconds] = keyStore.streamAdd.mock.calls[0];
    expect(key).toBe(
      `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:${AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1").bucketId}`
    );
    expect(id).toBe("*");
    expect(maxLen).toBeGreaterThan(0);
    // The shard has to carry an age bound from its very first append: nothing else gives it one
    // until the aggregation cron next visits the key, and that visit may never come.
    expect(expiryInSeconds).toBe(KEY_TTL_SECONDS);
    expect(JSON.parse(fields.data)).toMatchObject({
      distinctId: "user-1",
      event: TelemetryEventType.SecretPulled,
      organizationId: "org-1"
    });
    // The event must not be captured directly: it is aggregated by the cron.
    expect(postHogClient.capture).not.toHaveBeenCalled();
  });

  test("should add an event resent within its dedup window to the stream once", async () => {
    // Setup
    const { keyStore, telemetryService } = createHarness();
    const claimed = new Set<string>();
    keyStore.setItemWithExpiryNX.mockImplementation((async (key: string) => {
      if (claimed.has(key)) return null;
      claimed.add(key);
      return "OK";
    }) as never);
    const report = {
      event: TelemetryEventType.AgentVaultProxyRequestsBrokered as const,
      distinctId: "agent-vault-proxy-proxy-1",
      organizationId: "org-1",
      dedup: { key: "report-1", ttlSeconds: 60 },
      properties: { orgId: "org-1", requests: 12 }
    };

    // Action
    await telemetryService.record(report);
    await telemetryService.record(report);

    // Assert
    expect(keyStore.streamAdd).toHaveBeenCalledTimes(1);
  });

  test("should land all events for one distinctId on the same shard", async () => {
    // Setup
    const { keyStore, telemetryService } = createHarness();

    // Action
    await telemetryService.record(pulledEvent({ properties: { numberOfSecrets: 1 } }) as never);
    await telemetryService.record(pulledEvent({ properties: { numberOfSecrets: 2 } }) as never);

    // Assert
    const keys = keyStore.streamAdd.mock.calls.map((call) => call[0]);
    expect(new Set(keys).size).toBe(1);
  });

  test("should drain a shard by key, then trim what it published", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    const { bucketId } = AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1");
    const streamKey = `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:${bucketId}`;

    const lastId = seed(streamKey, [pulledEvent(), pulledEvent({ properties: { numberOfSecrets: 4 } })]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    const captures = postHogClient.capture.mock.calls.map(([arg]) => arg as Record<string, unknown>);
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({
      event: `${TelemetryEventType.SecretPulled} aggregated`,
      distinctId: "user-1"
    });
    expect(captures[0].properties).toMatchObject({ count: 2, numberOfSecrets: 7, orgId: "org-1" });

    expect(drainTrims(keyStore)).toEqual([[streamKey, lastId, true]]);
  });

  test("should attempt the hourly groupIdentify claim once per org, not once per actor", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    keyStore.setItemWithExpiryNX.mockResolvedValue("OK");

    // Four actors, two orgs, spread across whichever shards their distinctIds hash to.
    const byShard = new Map<string, Record<string, unknown>[]>();
    for (const [distinctId, organizationId] of [
      ["user-1", "org-1"],
      ["user-2", "org-1"],
      ["user-3", "org-2"],
      ["user-4", "org-2"]
    ]) {
      const shard = `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:${AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, distinctId).bucketId}`;
      byShard.set(shard, [...(byShard.get(shard) ?? []), pulledEvent({ distinctId, organizationId })]);
    }

    byShard.forEach((payloads, shard) => seed(shard, payloads));

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(postHogClient.capture).toHaveBeenCalledTimes(4);
    expect(keyStore.setItemWithExpiryNX).toHaveBeenCalledTimes(2);
    expect(postHogClient.groupIdentify).toHaveBeenCalledTimes(2);
    expect(
      postHogClient.groupIdentify.mock.calls.map(([arg]) => (arg as { groupKey: string }).groupKey).sort()
    ).toEqual(["org-1", "org-2"]);
  });

  test("should leave the shard untrimmed when publishing fails, so the batch is retried", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();

    seed(FIRST_SHARD, [pulledEvent()]);
    postHogClient.capture.mockImplementationOnce(() => {
      throw new Error("posthog down");
    });

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(drainTrims(keyStore)).toHaveLength(0);
  });

  test("should confirm delivery with the SDK before trimming the drained entries", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    const order: string[] = [];

    seed(FIRST_SHARD, [pulledEvent()]);
    postHogClient.capture.mockImplementation(() => {
      order.push("capture");
    });
    postHogClient.flush.mockImplementation(async () => {
      order.push("flush");
    });
    keyStore.streamTrim.mockImplementation(async (_key, _minId, inclusive) => {
      if (inclusive) order.push("trim");
      return 0;
    });

    // Action
    await eventAggregationService.publishBufferedEvents();

    // `capture` only enqueues in memory, so trimming before the flush resolves would drop the only
    // durable copy of the batch while it is still undelivered.
    // Assert
    expect(order).toEqual(["capture", "flush", "trim"]);
  });

  test("should leave the shard untrimmed when the delivery flush fails, so the batch is retried", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();

    seed(FIRST_SHARD, [pulledEvent()]);
    postHogClient.flush.mockRejectedValueOnce(new Error("posthog batch rejected"));

    // Action
    await expect(eventAggregationService.publishBufferedEvents()).rejects.toThrow("[refused=1]");

    // Assert
    expect(postHogClient.capture).toHaveBeenCalledTimes(1);
    expect(drainTrims(keyStore)).toHaveLength(0);
  });

  // The SDK sends by itself once a batch is queued and only reports a refusal there through the client's error event.
  test("should leave the shard untrimmed when its client reports a refusal the awaited flush did not see", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();

    seed(FIRST_SHARD, [pulledEvent()]);
    postHogClient.flush.mockImplementationOnce(async () => {
      emitClientError(new Error("posthog batch rejected in the background"));
    });

    // Action
    await expect(eventAggregationService.publishBufferedEvents()).rejects.toThrow("[refused=1]");

    // Assert
    expect(drainTrims(keyStore)).toHaveLength(0);
  });

  // One refused range used to stop every shard after it, so a batch PostHog always rejects starved them all.
  test("should keep draining the other shards when PostHog refuses one range, then reject so the cron retries", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();

    seed(FIRST_SHARD, [pulledEvent()]);
    const laterLastId = seed(LATER_SHARD, [pulledEvent({ event: TelemetryEventType.MachineIdentityLogin })]);
    postHogClient.flush.mockRejectedValueOnce(new Error("posthog batch rejected"));

    // Action
    await expect(eventAggregationService.publishBufferedEvents()).rejects.toThrow("[refused=1]");

    // Assert
    expect(drainTrims(keyStore)).toEqual([[LATER_SHARD, laterLastId, true]]);
    expect(retentionTrims(keyStore)).toHaveLength(SHARD_COUNT);
    expect(keyStore.setExpiry).toHaveBeenCalledWith(expect.stringContaining("telemetry-agg-stream:"), KEY_TTL_SECONDS);
  });

  // Every refused range waits out the SDK's retries, so pushing on through an outage burns the whole run.
  test("should stop starting new ranges once several are refused with none accepted, but still age every shard out", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    const shards = Array.from(
      { length: BUCKET_CONCURRENCY + 1 },
      (_, i) => `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:bucket-${i.toString().padStart(2, "0")}`
    );
    shards.forEach((shard) => seed(shard, [pulledEvent()]));
    postHogClient.flush.mockRejectedValue(new Error("posthog down"));

    // Action
    await expect(eventAggregationService.publishBufferedEvents()).rejects.toThrow("stopped early");

    // Assert
    expect(keyStore.streamRange.mock.calls.some(([key]) => key === shards[BUCKET_CONCURRENCY])).toBe(false);
    expect(drainTrims(keyStore)).toHaveLength(0);
    expect(retentionTrims(keyStore)).toHaveLength(SHARD_COUNT);
    expect(keyStore.setExpiry.mock.calls.filter(([key]) => key.startsWith("telemetry-agg-stream:"))).toHaveLength(
      SHARD_COUNT
    );
  });

  test("should count a range PostHog rejects as invalid only in a run that delivered other ranges", async () => {
    // Setup
    const { eventAggregationService, seed, items } = createHarness();

    seed(FIRST_SHARD, [pulledEvent()]);
    seed(LATER_SHARD, [pulledEvent({ event: TelemetryEventType.MachineIdentityLogin })]);
    postHogClient.flush.mockRejectedValueOnce(httpError(400));

    // Action
    await expect(eventAggregationService.publishBufferedEvents()).rejects.toThrow("[refused=1]");

    // Assert
    expect(items.get(attemptsKeyOf(FIRST_SHARD))).toBe("1");
    expect(items.has(attemptsKeyOf(LATER_SHARD))).toBe(false);
  });

  // Counting outage runs would drop ranges the retention window is meant to keep through the outage.
  test("should never count a refusal in a run that delivered nothing", async () => {
    // Setup
    const { eventAggregationService, seed, items } = createHarness();

    seed(FIRST_SHARD, [pulledEvent()]);
    postHogClient.flush.mockRejectedValue(httpError(400));

    // Action
    await expect(eventAggregationService.publishBufferedEvents()).rejects.toThrow();

    // Assert
    expect(items.has(attemptsKeyOf(FIRST_SHARD))).toBe(false);
  });

  // An intermittent outage refuses some ranges while others get through; those ranges are recoverable and have to stay
  // buffered until retention, however many runs it lasts.
  test.each([
    ["a 5xx", () => httpError(503)],
    ["a 429", () => httpError(429)],
    ["a 408", () => httpError(408)],
    ["a network error", () => new Error("fetch failed")]
  ])(
    "should never count or drops a range refused with %s, even in runs that delivered others",
    async (_, makeError) => {
      // Setup
      const { keyStore, eventAggregationService, seed, items } = createHarness();

      seed(FIRST_SHARD, [pulledEvent()]);
      // Action
      for (let runNo = 0; runNo < TELEMETRY_RANGE_MAX_REFUSED_RUNS * 2; runNo += 1) {
        seed(LATER_SHARD, [pulledEvent({ event: TelemetryEventType.MachineIdentityLogin })]);
        postHogClient.flush.mockRejectedValueOnce(makeError());
        // eslint-disable-next-line no-await-in-loop
        await expect(eventAggregationService.publishBufferedEvents()).rejects.toThrow("[refused=1]");
      }

      // Assert
      expect(items.has(attemptsKeyOf(FIRST_SHARD))).toBe(false);
      expect(drainTrims(keyStore).filter(([key]) => key === FIRST_SHARD)).toHaveLength(0);
      expect(metrics.recordProductAnalyticsDroppedMetric).not.toHaveBeenCalledWith(
        expect.objectContaining({ reason: "rejected" })
      );
    }
  );

  test("should drop a range only after PostHog rejects it as invalid again, then drain what came after", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed, items } = createHarness();

    const refusedLastId = seed(FIRST_SHARD, [pulledEvent(), pulledEvent({ distinctId: "user-2" })]);
    items.set(publishingKeyOf(FIRST_SHARD), refusedLastId);
    items.set(attemptsKeyOf(FIRST_SHARD), String(TELEMETRY_RANGE_MAX_REFUSED_RUNS - 1));
    const laterLastId = seed(FIRST_SHARD, [pulledEvent({ distinctId: "user-3" })]);
    seed(LATER_SHARD, [pulledEvent({ event: TelemetryEventType.MachineIdentityLogin })]);
    postHogClient.flush.mockRejectedValueOnce(httpError(400));

    // Action
    await expect(eventAggregationService.publishBufferedEvents()).rejects.toThrow("[refused=1]");

    // Assert
    expect(captured().map(({ distinctId }) => distinctId)).toEqual(expect.arrayContaining(["user-1", "user-2"]));
    expect(drainTrims(keyStore).filter(([key]) => key === FIRST_SHARD)).toEqual([[FIRST_SHARD, refusedLastId, true]]);
    expect(metrics.recordProductAnalyticsDroppedMetric).toHaveBeenCalledWith({
      eventType: TelemetryEventType.SecretPulled,
      reason: "rejected",
      count: 2
    });
    expect(items.has(publishingKeyOf(FIRST_SHARD))).toBe(false);
    expect(items.has(attemptsKeyOf(FIRST_SHARD))).toBe(false);

    postHogClient.capture.mockClear();
    await eventAggregationService.publishBufferedEvents();

    expect(captured().map(({ distinctId }) => distinctId)).toEqual(["user-3"]);
    expect(
      drainTrims(keyStore)
        .filter(([key]) => key === FIRST_SHARD)
        .at(-1)
    ).toEqual([FIRST_SHARD, laterLastId, true]);
  });

  test("should deliver a range at the refusal limit when the retry succeeds, instead of dropping it", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed, items } = createHarness();

    const refusedLastId = seed(FIRST_SHARD, [pulledEvent()]);
    items.set(publishingKeyOf(FIRST_SHARD), refusedLastId);
    items.set(attemptsKeyOf(FIRST_SHARD), String(TELEMETRY_RANGE_MAX_REFUSED_RUNS - 1));

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(captured()).toHaveLength(1);
    expect(drainTrims(keyStore)).toEqual([[FIRST_SHARD, refusedLastId, true]]);
    expect(items.has(attemptsKeyOf(FIRST_SHARD))).toBe(false);
    expect(metrics.recordProductAnalyticsDroppedMetric).not.toHaveBeenCalledWith(
      expect.objectContaining({ reason: "rejected" })
    );
  });

  test("should clear the refusal count once the range is delivered", async () => {
    // Setup
    const { eventAggregationService, seed, items } = createHarness();

    const refusedLastId = seed(FIRST_SHARD, [pulledEvent()]);
    items.set(publishingKeyOf(FIRST_SHARD), refusedLastId);
    items.set(attemptsKeyOf(FIRST_SHARD), "2");

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(captured()).toHaveLength(1);
    expect(items.has(attemptsKeyOf(FIRST_SHARD))).toBe(false);
  });

  test("should stop draining at the deadline without failing the run, and still age every shard out", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();

    seed(FIRST_SHARD, [pulledEvent()]);

    // Action
    await eventAggregationService.publishBufferedEvents({ deadlineAt: Date.now() - 1 });

    // Assert
    expect(keyStore.streamRange).not.toHaveBeenCalled();
    expect(postHogClient.capture).not.toHaveBeenCalled();
    expect(retentionTrims(keyStore)).toHaveLength(SHARD_COUNT);
    expect(keyStore.setExpiry).toHaveBeenCalledTimes(SHARD_COUNT);
  });

  test("should fold a shard page by page into one event per group", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    const total = PAGE_SIZE * 2 + 500;

    const lastId = seed(
      FIRST_SHARD,
      Array.from({ length: total }, (_, i) =>
        pulledEvent({
          distinctId: i % 2 === 0 ? "user-1" : "user-2",
          properties: { numberOfSecrets: 2, environment: i % 4 === 0 ? "prod" : "dev", channel: "cli" }
        })
      )
    );

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    const pages = keyStore.streamRange.mock.calls.filter(([key]) => key === FIRST_SHARD);
    expect(pages).toHaveLength(3);
    expect(pages.every(([, , , count]) => count === PAGE_SIZE)).toBe(true);

    expect(captured()).toHaveLength(2);
    expect(captured()[0]).toMatchObject({
      distinctId: "user-1",
      properties: {
        count: total / 2,
        numberOfSecrets: total,
        environment: { prod: total / 4, dev: total / 4 },
        channel: { cli: total / 2 },
        numberOfSecretsByChannel: { cli: total },
        orgId: "org-1"
      }
    });
    expect(captured()[1]).toMatchObject({ distinctId: "user-2", properties: { count: total / 2 } });
    expect(drainTrims(keyStore)).toEqual([[FIRST_SHARD, lastId, true]]);
  });

  test("should count every occurrence of a payload it cannot parse as a drop", async () => {
    // Setup
    const { eventAggregationService, seed } = createHarness();

    seed(FIRST_SHARD, ["{not json", pulledEvent(), "{not json", pulledEvent()]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(captured()).toHaveLength(1);
    expect(captured()[0]).toMatchObject({ properties: { count: 2, numberOfSecrets: 6 } });
    expect(metrics.recordProductAnalyticsDroppedMetric).toHaveBeenCalledWith({
      eventType: TelemetryEventType.SecretPulled,
      reason: "unparseable",
      count: 2
    });
    expect(metrics.recordProductAnalyticsPublishedMetric).toHaveBeenCalledWith({
      eventType: TelemetryEventType.SecretPulled,
      count: 2
    });
  });

  test("should keep actors, orgs and breakdown values apart when grouping", async () => {
    // Setup
    const { eventAggregationService, seed } = createHarness();
    const issued = (overrides: Record<string, unknown>) => ({
      distinctId: "user-1",
      event: TelemetryEventType.IssueCert,
      properties: { projectId: "p1", enrollmentType: "api", operation: "issue" },
      organizationId: "org-1",
      ...overrides
    });

    seed(`telemetry-agg-stream:${TelemetryEventType.IssueCert}:bucket-00`, [
      issued({}),
      issued({}),
      issued({ organizationId: "org-2" }),
      issued({ properties: { projectId: "p1", enrollmentType: "acme", operation: "issue" } }),
      issued({ properties: { projectId: "p1", operation: "issue" } }),
      // Would merge with the first group if key parts weren't length-prefixed.
      issued({ distinctId: "user-1org-1", organizationId: undefined })
    ]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(captured().map(({ distinctId, properties }) => ({ distinctId, properties }))).toEqual([
      {
        distinctId: "user-1",
        properties: { count: 2, projectId: "p1", enrollmentType: "api", operation: "issue", orgId: "org-1" }
      },
      {
        distinctId: "user-1",
        properties: { count: 1, projectId: "p1", enrollmentType: "api", operation: "issue", orgId: "org-2" }
      },
      {
        distinctId: "user-1",
        properties: { count: 1, projectId: "p1", enrollmentType: "acme", operation: "issue", orgId: "org-1" }
      },
      { distinctId: "user-1", properties: { count: 1, projectId: "p1", operation: "issue", orgId: "org-1" } },
      {
        distinctId: "user-1org-1",
        properties: { count: 1, projectId: "p1", enrollmentType: "api", operation: "issue" }
      }
    ]);
  });

  test("should sum MCP tool calls per member, org, gateway hosting and app", async () => {
    // Setup
    const { eventAggregationService, seed } = createHarness();
    const called = (overrides: Record<string, unknown>) => ({
      distinctId: "ana@acme.com",
      event: TelemetryEventType.AgentVaultMcpToolCalled,
      properties: { orgId: "org-1", hosting: "managed", clientKey: "claude", calls: 1 },
      organizationId: "org-1",
      ...overrides
    });

    seed(`telemetry-agg-stream:${TelemetryEventType.AgentVaultMcpToolCalled}:bucket-00`, [
      called({}),
      called({}),
      called({ properties: { orgId: "org-1", hosting: "managed", clientKey: "codex", calls: 1 } }),
      called({
        distinctId: "agent-vault-proxy-gw-1",
        properties: { orgId: "org-1", hosting: "self-hosted", clientKey: "unknown", calls: 40 }
      })
    ]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(captured().map(({ distinctId, properties }) => ({ distinctId, properties }))).toEqual([
      {
        distinctId: "ana@acme.com",
        properties: { count: 2, orgId: "org-1", hosting: "managed", clientKey: "claude", calls: 2 }
      },
      {
        distinctId: "ana@acme.com",
        properties: { count: 1, orgId: "org-1", hosting: "managed", clientKey: "codex", calls: 1 }
      },
      {
        distinctId: "agent-vault-proxy-gw-1",
        properties: { count: 1, orgId: "org-1", hosting: "self-hosted", clientKey: "unknown", calls: 40 }
      }
    ]);
  });

  test("should keep draining a backed-up shard past the collection ceiling", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed, streams } = createHarness();

    seed(
      FIRST_SHARD,
      Array.from({ length: COLLECT_CEILING + 10 }, () => pulledEvent())
    );

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(captured().map(({ properties }) => (properties as { count: number }).count)).toEqual([COLLECT_CEILING, 10]);
    expect(drainTrims(keyStore)).toHaveLength(2);
    expect(streams.get(FIRST_SHARD)).toHaveLength(0);
  }, 20_000);

  test("should warn when a shard was at its entry cap, where Redis drops the oldest events unreported", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    seed(
      FIRST_SHARD,
      Array.from({ length: COLLECT_CEILING }, () => pulledEvent())
    );
    keyStore.streamLength.mockResolvedValue(MAX_ENTRIES - COLLECT_CEILING);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("at its 100000 entry cap"));
  }, 20_000);

  // An outage is when a shard fills up, and nothing is published then, so the warning can't depend on delivery.
  test("should warn about a full shard even when none of it could be published", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    seed(FIRST_SHARD, [pulledEvent()]);
    keyStore.streamLength.mockImplementation(async (key) => (key === FIRST_SHARD ? MAX_ENTRIES : 0));
    postHogClient.flush.mockRejectedValueOnce(new Error("PostHog is down"));

    // Action
    await expect(eventAggregationService.publishBufferedEvents()).rejects.toThrow();

    // Assert
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("at its 100000 entry cap"));
  });

  test("should measure only the shards that could have been full", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    metrics.isTelemetryEnabled.mockReturnValue(false);
    seed(FIRST_SHARD, [pulledEvent()]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(keyStore.streamLength).not.toHaveBeenCalled();
  });

  // flush() has no time limit of its own, and a run still uploading at the next fire shares its shards with it.
  test("should stop waiting for an upload that outlasts the run, and leave the shard for the next one", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed, items } = createHarness();
    const lastId = seed(FIRST_SHARD, [pulledEvent()]);
    postHogClient.flush.mockImplementationOnce(() => new Promise<undefined>(() => {}));

    // Action
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const run = eventAggregationService.publishBufferedEvents({ deadlineAt: Date.now() + 1_000 });
      const outcome = expect(run).rejects.toThrow("[timedOut=1]");
      while (postHogClient.flush.mock.calls.length === 0) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
      }
      await vi.advanceTimersByTimeAsync(12_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }

    // Assert
    expect(drainTrims(keyStore)).toHaveLength(0);
    expect(items.get(publishingKeyOf(FIRST_SHARD))).toBe(lastId);
  });

  // A run that outlived its window may finish after a later run recorded its own range under the same key.
  test("should leave a recorded range that another run wrote", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed, items } = createHarness();
    seed(FIRST_SHARD, [pulledEvent()]);
    const trimStream = keyStore.streamTrim.getMockImplementation()!;
    keyStore.streamTrim.mockImplementation(async (key, minId, inclusive) => {
      if (inclusive) items.set(publishingKeyOf(FIRST_SHARD), "9999999999999-0");
      return trimStream(key, minId, inclusive);
    });

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(items.get(publishingKeyOf(FIRST_SHARD))).toBe("9999999999999-0");
  });

  test("should warn when an aggregated event is large enough that PostHog may discard it", async () => {
    // Setup
    const { eventAggregationService, seed } = createHarness();
    seed(FIRST_SHARD, [
      pulledEvent({ properties: { numberOfSecrets: 1, secretPath: "x".repeat(600 * 1024) } }),
      pulledEvent({ distinctId: "user-2" })
    ]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    const sizeWarnings = loggerMock.warn.mock.calls.filter(([message]) => String(message).includes("discards events"));
    expect(sizeWarnings).toHaveLength(1);
    expect(sizeWarnings[0][0]).toContain("distinctId=user-1");
    expect(captured()).toHaveLength(2);
  });

  test("should record the range it is about to publish, and clear it only after the trim", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed, items } = createHarness();
    const order: string[] = [];

    const lastId = seed(FIRST_SHARD, [pulledEvent()]);
    keyStore.setItemWithExpiry.mockImplementation(async (key, _ttl, value) => {
      order.push(`record ${value}`);
      items.set(key, value);
      return "OK";
    });
    postHogClient.capture.mockImplementation(() => {
      order.push("capture");
    });
    keyStore.streamTrim.mockImplementation(async (_key, _minId, inclusive) => {
      if (inclusive) order.push("trim");
      return 0;
    });
    keyStore.deleteItemIfValue.mockImplementation(async (key, value) => {
      order.push(`clear ${value}`);
      return items.delete(key);
    });

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(order).toEqual([`record ${lastId}`, "capture", "trim", `clear ${lastId}`]);
    expect(keyStore.setItemWithExpiry).toHaveBeenCalledWith(publishingKeyOf(FIRST_SHARD), KEY_TTL_SECONDS, lastId);
  });

  // If a run dies after PostHog took the batch but before the trim, the next run has to re-send that same
  // range under the same ids, not fold it into a bigger event.
  test("should publish an interrupted range again under the same event ids, then the events that came after", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed, items, streams } = createHarness();

    const interruptedLastId = seed(FIRST_SHARD, [pulledEvent(), pulledEvent({ distinctId: "user-2" })]);
    const trimStream = keyStore.streamTrim.getMockImplementation()!;
    keyStore.streamTrim.mockImplementation(async (_key, _minId, inclusive) => {
      if (inclusive) throw new Error("worker died before the trim");
      return 0;
    });

    // Action
    await eventAggregationService.publishBufferedEvents();
    keyStore.streamTrim.mockImplementation(trimStream);

    const firstAttempt = captured();
    // Assert
    expect(firstAttempt).toHaveLength(2);
    expect(items.get(publishingKeyOf(FIRST_SHARD))).toBe(interruptedLastId);

    postHogClient.capture.mockClear();
    const laterLastId = seed(FIRST_SHARD, [pulledEvent(), pulledEvent()]);

    await eventAggregationService.publishBufferedEvents();

    const secondAttempt = captured();
    expect(secondAttempt).toHaveLength(3);
    expect(secondAttempt.slice(0, 2)).toEqual(firstAttempt);
    expect(secondAttempt[2]).toMatchObject({ distinctId: "user-1", properties: { count: 2 } });
    expect(secondAttempt[2].uuid).not.toBe(firstAttempt[0].uuid);
    expect(drainTrims(keyStore).slice(-2)).toEqual([
      [FIRST_SHARD, interruptedLastId, true],
      [FIRST_SHARD, laterLastId, true]
    ]);
    expect(items.has(publishingKeyOf(FIRST_SHARD))).toBe(false);
    expect(streams.get(FIRST_SHARD)).toHaveLength(0);
  });

  test("should clear a recorded range that was already trimmed and drain what came after", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed, items } = createHarness();

    items.set(publishingKeyOf(FIRST_SHARD), `${Date.now() - 1000}-0`);
    const lastId = seed(FIRST_SHARD, [pulledEvent()]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(captured()).toHaveLength(1);
    expect(drainTrims(keyStore)).toEqual([[FIRST_SHARD, lastId, true]]);
    expect(items.has(publishingKeyOf(FIRST_SHARD))).toBe(false);
  });

  test("should stamp each aggregated event with a valid id and the time of the range it covers", async () => {
    // Setup
    const { eventAggregationService, seed } = createHarness();

    const lastId = seed(FIRST_SHARD, [pulledEvent(), pulledEvent({ distinctId: "user-2" })]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    const [first, second] = captured();
    expect(first.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second.uuid).not.toBe(first.uuid);
    expect(first.timestamp).toEqual(new Date(Number(lastId.split("-")[0])));
  });

  test("should skip an unparseable entry rather than dropping the whole shard", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();

    const lastId = seed(FIRST_SHARD, ["{not json", pulledEvent()]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(postHogClient.capture).toHaveBeenCalledTimes(1);
    expect(keyStore.streamTrim).toHaveBeenCalledWith(FIRST_SHARD, lastId, true);
  });

  test("should age every shard out to the retention window on each run", async () => {
    // Setup
    const { keyStore, eventAggregationService } = createHarness();

    const startedAt = Date.now();
    // Action
    await eventAggregationService.publishBufferedEvents();
    // Assert
    const trims = retentionTrims(keyStore);

    // Exactly one trim per (event type, bucket), covering every bucket.
    expect(trims).toHaveLength(SHARD_COUNT);
    expect(new Set(trims.map(([key]) => key)).size).toBe(SHARD_COUNT);
    expect(new Set(trims.map(([key]) => key.split(":").pop())).size).toBe(BUCKET_COUNT);

    for (const [, minId] of trims) {
      const [timestamp, sequence] = minId.split("-");
      expect(sequence).toBe("0");
      expect(Number(timestamp)).toBeGreaterThanOrEqual(startedAt - RETENTION_MS);
      expect(Number(timestamp)).toBeLessThanOrEqual(Date.now() - RETENTION_MS);
    }
  });

  test("should age the shard out even when publishing fails", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();

    seed(FIRST_SHARD, [pulledEvent()]);
    postHogClient.capture.mockImplementationOnce(() => {
      throw new Error("posthog down");
    });

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Retention must not be coupled to the drain: a shard whose publish throws on every tick would
    // otherwise grow until MAXLEN evicts it, with nothing bounding how long it sits in Redis.
    // Assert
    expect(drainTrims(keyStore)).toHaveLength(0);
    expect(retentionTrims(keyStore)).toHaveLength(SHARD_COUNT);
  });

  test("should bound how many shards it holds in memory at once", async () => {
    // Setup
    const { keyStore, eventAggregationService } = createHarness();

    // The per-shard collection ceiling only bounds the cron's footprint if the number of shards
    // in flight is bounded too, and nothing else in the run observes that.
    let inFlight = 0;
    let peakInFlight = 0;
    keyStore.streamRange.mockImplementation(async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return [[`${Date.now()}-0`, ["data", JSON.stringify(pulledEvent())]]];
    });

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(keyStore.streamRange).toHaveBeenCalledTimes(SHARD_COUNT);
    expect(peakInFlight).toBeGreaterThan(0);
    expect(peakInFlight).toBeLessThanOrEqual(BUCKET_CONCURRENCY);
  });

  test("should refresh the key expiry on every shard so an orphaned shard self-cleans", async () => {
    // Setup
    const { keyStore, eventAggregationService } = createHarness();

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    const { calls } = keyStore.setExpiry.mock;
    expect(calls).toHaveLength(SHARD_COUNT);
    expect(new Set(calls.map(([key]) => key)).size).toBe(SHARD_COUNT);
    // The TTL only ever reaps a shard this run no longer visits. On a shard that is still written,
    // the age trim has to be what drops entries, so the TTL must outlive the retention window.
    for (const [, ttlSeconds] of calls) {
      expect(ttlSeconds).toBe(KEY_TTL_SECONDS);
      expect(ttlSeconds * 1000).toBeGreaterThan(RETENTION_MS);
    }
  });

  test("should refresh the key expiry even when publishing fails", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();

    seed(FIRST_SHARD, [pulledEvent()]);
    postHogClient.capture.mockImplementationOnce(() => {
      throw new Error("posthog down");
    });

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(drainTrims(keyStore)).toHaveLength(0);
    expect(keyStore.setExpiry).toHaveBeenCalledTimes(SHARD_COUNT);
  });

  test("should drain a shard whose expiry refresh fails", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    const { bucketId } = AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1");
    const streamKey = `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:${bucketId}`;

    keyStore.setExpiry.mockImplementation(async (key) => {
      if (key === streamKey) throw new Error("redis hiccup");
      return 1;
    });
    const lastId = seed(streamKey, [pulledEvent()]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(postHogClient.capture).toHaveBeenCalledTimes(1);
    expect(retentionTrims(keyStore)).toHaveLength(SHARD_COUNT);
    expect(drainTrims(keyStore)).toEqual([[streamKey, lastId, true]]);
  });

  test("should drain a shard whose retention trim fails", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    const { bucketId } = AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1");
    const streamKey = `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:${bucketId}`;

    keyStore.streamTrim.mockImplementation(async (key, _minId, inclusive) => {
      if (key === streamKey && inclusive === undefined) throw new Error("redis hiccup");
      return 0;
    });
    const lastId = seed(streamKey, [pulledEvent()]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(postHogClient.capture).toHaveBeenCalledTimes(1);
    expect(drainTrims(keyStore)).toEqual([[streamKey, lastId, true]]);
  });
  test("should count what the retention trim aged out as a drop, and warn once per event type", async () => {
    // Setup
    const { keyStore, eventAggregationService } = createHarness();
    const { bucketId } = AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1");
    const streamKey = `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:${bucketId}`;

    keyStore.streamTrim.mockImplementation(async (key, _minId, inclusive) =>
      key === streamKey && inclusive === undefined ? 4 : 0
    );

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(metrics.recordProductAnalyticsDroppedMetric).toHaveBeenCalledWith({
      eventType: TelemetryEventType.SecretPulled,
      reason: "retention",
      count: 4
    });
    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
  });

  test("should count an entry it cannot parse as a drop rather than losing it silently", async () => {
    // Setup
    const { eventAggregationService, seed } = createHarness();
    const { bucketId } = AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1");
    const streamKey = `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:${bucketId}`;

    seed(streamKey, [pulledEvent(), "{not json"]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(metrics.recordProductAnalyticsDroppedMetric).toHaveBeenCalledWith({
      eventType: TelemetryEventType.SecretPulled,
      reason: "unparseable",
      count: 1
    });
    expect(metrics.recordProductAnalyticsPublishedMetric).toHaveBeenCalledWith({
      eventType: TelemetryEventType.SecretPulled,
      count: 1
    });
  });

  test("should report the shard backlog the run left behind, measured after the drain trim", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    const { bucketId } = AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1");
    const streamKey = `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:${bucketId}`;
    const trimmedBeforeLength: boolean[] = [];

    seed(streamKey, [pulledEvent()]);
    keyStore.streamLength.mockImplementation(async (key) => {
      trimmedBeforeLength.push(drainTrims(keyStore).some(([trimmedKey]) => trimmedKey === key));
      return 12;
    });

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Only the drained shard is measured; an empty shard reports zero without spending a round trip.
    // Assert
    expect(keyStore.streamLength).toHaveBeenCalledTimes(1);
    expect(trimmedBeforeLength).toEqual([true]);
    expect(metrics.recordProductAnalyticsBacklogMetric).toHaveBeenCalledWith({
      eventType: TelemetryEventType.SecretPulled,
      backlog: 12
    });
    expect(metrics.recordProductAnalyticsBacklogMetric).toHaveBeenCalledWith({
      eventType: TelemetryEventType.SecretPulled,
      backlog: 0
    });
  });

  // capture() enqueues on a later turn of the event loop, so a flush issued in the same tick as the
  // capture loop finds an empty queue and sends nothing, while reporting success to a drain that then
  // trims. Awaiting the publish is not enough: only yielding past the pending work drains it, which is
  // what the deferred capture here stands in for.
  test("should let the captures settle before the flush that gates the trim", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    let captureSettled = false;
    let flushSawSettledCaptures = false;

    seed(FIRST_SHARD, [pulledEvent()]);
    postHogClient.capture.mockImplementation(() => {
      setImmediate(() => {
        captureSettled = true;
      });
    });
    postHogClient.flush.mockImplementation(async () => {
      flushSawSettledCaptures = captureSettled;
    });

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(flushSawSettledCaptures).toBe(true);
    expect(drainTrims(keyStore)).toHaveLength(1);
  });

  // A client of its own per range is what ties every error the client reports to that range.
  test("should publish each range through a client of its own, leaving the shared client at the SDK defaults", async () => {
    // Setup
    const { eventAggregationService, seed } = createHarness();
    seed(FIRST_SHARD, [pulledEvent()]);
    seed(LATER_SHARD, [pulledEvent({ event: TelemetryEventType.MachineIdentityLogin })]);
    const clientsBefore = vi.mocked(PostHog).mock.calls.length;

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    const { calls } = vi.mocked(PostHog).mock;
    expect(calls.length - clientsBefore).toBe(2);
    const [, sharedOptions] = calls[0] as [string, Record<string, unknown>];
    expect(sharedOptions).not.toHaveProperty("maxQueueSize");
    expect(sharedOptions).not.toHaveProperty("maxBatchSize");
  });

  // The SDK drops the OLDEST on overflow, logged at info only, and sends 100 per request by default, one request at a
  // time. A timer would keep a dropped client alive until it fires.
  test("should size a range client for a whole range and leave no timer behind", async () => {
    // Setup
    const { eventAggregationService, seed } = createHarness();
    seed(FIRST_SHARD, [pulledEvent()]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    const [, options] = vi.mocked(PostHog).mock.calls.at(-1) as [
      string,
      { maxQueueSize?: number; maxBatchSize?: number; flushAt?: number; flushInterval?: number }
    ];
    expect(options.maxQueueSize).toBeGreaterThanOrEqual(COLLECT_CEILING);
    expect(options.maxBatchSize).toBe(1_000);
    expect(options.flushAt).toBe(options.maxBatchSize);
    expect(options.flushInterval).toBe(0);
  });

  test("should skip the backlog round trip when nothing will export it", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    const { bucketId } = AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1");
    const streamKey = `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:${bucketId}`;

    metrics.isTelemetryEnabled.mockReturnValue(false);
    const lastId = seed(streamKey, [pulledEvent()]);

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(keyStore.streamLength).not.toHaveBeenCalled();
    expect(drainTrims(keyStore)).toEqual([[streamKey, lastId, true]]);
  });

  test("should publish the batch even when the backlog measurement fails", async () => {
    // Setup
    const { keyStore, eventAggregationService, seed } = createHarness();
    const { bucketId } = AggregationShard.forDistinctId(TelemetryEventType.SecretPulled, "user-1");
    const streamKey = `telemetry-agg-stream:${TelemetryEventType.SecretPulled}:${bucketId}`;

    const lastId = seed(streamKey, [pulledEvent()]);
    keyStore.streamLength.mockRejectedValue(new Error("redis hiccup"));

    // Action
    await eventAggregationService.publishBufferedEvents();

    // Assert
    expect(postHogClient.capture).toHaveBeenCalledTimes(1);
    expect(drainTrims(keyStore)).toEqual([[streamKey, lastId, true]]);
  });
});
