import { describe, expect, test } from "vitest";

import { StreamDelivery, StreamDeliveryOutcome, TLogStreamBatchLimit } from "./stream-delivery";
import { MAX_ATTEMPTS } from "./stream-delivery-limits";

// padBytes drives the byte cap deterministically.
const delivery = (index: number, { padBytes = 0, attempts = 0 }: { padBytes?: number; attempts?: number } = {}) =>
  StreamDelivery.restore({
    id: String(index),
    streamId: "stream-1",
    orgId: "org-1",
    payload: {
      id: `log-${index.toString().padStart(6, "0")}`,
      createdAt: "2026-11-19T10:00:00.000Z",
      eventMetadata: { pad: "x".repeat(padBytes) }
    },
    attempts
  });

const bytesOf = (chunk: StreamDelivery[]) =>
  chunk.reduce((total, item) => total + Buffer.byteLength(JSON.stringify(item.payload), "utf8"), 0);

const COUNT_BOUND_LIMIT: TLogStreamBatchLimit = { maxLogs: 4, maxBytes: 10 * 1024 * 1024 };
const BYTE_BOUND_LIMIT: TLogStreamBatchLimit = { maxLogs: 10_000, maxBytes: 1_024 };

describe("StreamDelivery.chunkByBatchLimit", () => {
  test("should return no chunks for no deliveries", () => {
    // Action
    const chunks = StreamDelivery.chunkByBatchLimit([], COUNT_BOUND_LIMIT);

    // Assert
    expect(chunks).toEqual([]);
  });

  test("should return a single chunk when both caps fit", () => {
    // Setup
    const deliveries = [delivery(1), delivery(2), delivery(3)];

    // Action
    const chunks = StreamDelivery.chunkByBatchLimit(deliveries, COUNT_BOUND_LIMIT);

    // Assert
    expect(chunks).toEqual([deliveries]);
  });

  test("should respect the count cap", () => {
    // Setup
    const deliveries = Array.from({ length: COUNT_BOUND_LIMIT.maxLogs + 1 }, (_, i) => delivery(i));

    // Action
    const chunks = StreamDelivery.chunkByBatchLimit(deliveries, COUNT_BOUND_LIMIT);

    // Assert
    expect(chunks.map((chunk) => chunk.length)).toEqual([COUNT_BOUND_LIMIT.maxLogs, 1]);
  });

  test("should respect the byte cap", () => {
    // Setup
    const padBytes = Math.floor(BYTE_BOUND_LIMIT.maxBytes / 2);
    const deliveries = [delivery(1, { padBytes }), delivery(2, { padBytes })];

    // Action
    const chunks = StreamDelivery.chunkByBatchLimit(deliveries, BYTE_BOUND_LIMIT);

    // Assert
    expect(chunks.map((chunk) => chunk.length)).toEqual([1, 1]);
    chunks.forEach((chunk) => expect(bytesOf(chunk)).toBeLessThanOrEqual(BYTE_BOUND_LIMIT.maxBytes));
  });

  test("should send an oversized delivery as its own chunk", () => {
    // Setup
    const [small, oversized, trailing] = [
      delivery(1),
      delivery(2, { padBytes: BYTE_BOUND_LIMIT.maxBytes + 100 }),
      delivery(3)
    ];

    // Action
    const chunks = StreamDelivery.chunkByBatchLimit([small, oversized, trailing], BYTE_BOUND_LIMIT);

    // Assert
    expect(chunks).toEqual([[small], [oversized], [trailing]]);
  });

  test("should fill each chunk before opening the next, keeping every delivery once", () => {
    // Setup
    const deliveries = Array.from({ length: COUNT_BOUND_LIMIT.maxLogs * 2 + 1 }, (_, i) => delivery(i));

    // Action
    const chunks = StreamDelivery.chunkByBatchLimit(deliveries, COUNT_BOUND_LIMIT);

    // Assert
    expect(chunks.map((chunk) => chunk.length)).toEqual([COUNT_BOUND_LIMIT.maxLogs, COUNT_BOUND_LIMIT.maxLogs, 1]);
    expect(chunks.flat()).toEqual(deliveries);
  });

  test("should split by bytes before the count cap when payloads are medium sized", () => {
    // Setup
    const limit: TLogStreamBatchLimit = { maxLogs: 4, maxBytes: 1_024 };
    const padBytes = Math.floor(limit.maxBytes / 3);
    const deliveries = [1, 2, 3, 4].map((i) => delivery(i, { padBytes }));

    // Action
    const chunks = StreamDelivery.chunkByBatchLimit(deliveries, limit);

    // Assert
    expect(chunks.flat()).toHaveLength(4);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    chunks.forEach((chunk) => expect(bytesOf(chunk)).toBeLessThanOrEqual(limit.maxBytes));
  });

  test("should size what is sent, not what is stored", () => {
    // Setup
    const shrunk = delivery(1, { padBytes: BYTE_BOUND_LIMIT.maxBytes });
    shrunk.deliverAs({ id: "log-1", createdAt: "2026-11-19T10:00:00.000Z" });

    // Action
    const chunks = StreamDelivery.chunkByBatchLimit([shrunk, delivery(2)], BYTE_BOUND_LIMIT);

    // Assert
    expect(chunks).toHaveLength(1);
  });
});

describe("StreamDelivery.deliverAs", () => {
  test("should send the prepared payload and keep the stored one", () => {
    // Setup
    const prepared = delivery(1, { padBytes: 10 });
    const outgoing = { id: "log-000001", createdAt: "2026-11-19T10:00:00.000Z" };

    // Action
    prepared.deliverAs(outgoing);

    // Assert
    expect(prepared.outgoingPayload).toEqual(outgoing);
    expect(prepared.toJSON().payload).toEqual(delivery(1, { padBytes: 10 }).payload);
  });
});

describe("StreamDelivery.recordFailedAttempt", () => {
  test("should retry a delivery with attempts left", () => {
    // Setup
    const failed = delivery(1);

    // Action
    failed.recordFailedAttempt("upstream failure");

    // Assert
    expect(failed.outcome).toBe(StreamDeliveryOutcome.Retry);
    expect(failed.attempts).toBe(1);
    expect(failed.lastError).toBe("upstream failure");
  });

  test("should drop a delivery on its final attempt", () => {
    // Setup
    const failed = delivery(1, { attempts: MAX_ATTEMPTS - 1 });

    // Action
    failed.recordFailedAttempt("upstream failure");

    // Assert
    expect(failed.outcome).toBe(StreamDeliveryOutcome.Dropped);
    expect(failed.drawRetryDelayMs()).toBeNull();
  });

  test("should wait strictly longer after each further failure", () => {
    // Setup
    const [first, fourth] = [delivery(1), delivery(2, { attempts: 3 })];

    // Action
    first.recordFailedAttempt("upstream failure");
    fourth.recordFailedAttempt("upstream failure");

    // Assert
    expect(fourth.drawRetryDelayMs()!).toBeGreaterThan(first.drawRetryDelayMs()!);
    expect(first.drawRetryDelayMs()).toBeGreaterThanOrEqual(30_000);
  });
});

describe("StreamDelivery.expireClaim", () => {
  test("should retry a stale claim at once, spending an attempt", () => {
    // Setup
    const stale = delivery(1, { attempts: 1 });

    // Action
    stale.expireClaim();

    // Assert
    expect(stale.outcome).toBe(StreamDeliveryOutcome.Retry);
    expect(stale.attempts).toBe(2);
    expect(stale.drawRetryDelayMs()).toBe(0);
  });

  test("should drop a stale claim that used its last attempt, with the message the alert shows", () => {
    // Setup
    const stale = delivery(1, { attempts: MAX_ATTEMPTS - 1 });

    // Action
    stale.expireClaim();

    // Assert
    expect(stale.outcome).toBe(StreamDeliveryOutcome.Dropped);
    expect(stale.lastError).toBe("The delivery worker stopped during the final delivery attempt.");
  });
});

describe("StreamDelivery.markDelivered", () => {
  test("should mark the delivery delivered with no retry", () => {
    // Setup
    const sent = delivery(1);

    // Action
    sent.markDelivered();

    // Assert
    expect(sent.outcome).toBe(StreamDeliveryOutcome.Delivered);
    expect(sent.drawRetryDelayMs()).toBeNull();
  });
});
