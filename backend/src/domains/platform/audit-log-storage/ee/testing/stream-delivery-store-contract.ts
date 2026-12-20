import { randomUUID } from "node:crypto";

import { StreamDelivery, StreamDeliveryStatus } from "../models/stream-delivery";
import { TNewStreamDelivery, TStreamDeliveryStore } from "../services/dependencies";

export type TStoredStreamDeliveryRow = {
  id: string;
  streamId: string;
  auditLogId: string;
  status: StreamDeliveryStatus;
  attempts: number;
  nextRetryAt: Date;
  lockedAt: Date | null;
};

export type TStreamDeliveryStoreHarness = {
  store: TStreamDeliveryStore;
  // Runs the work on a store bound to one transaction.
  transaction: <T>(work: (store: TStreamDeliveryStore) => Promise<T>) => Promise<T>;
  // A stream for deliveries to point at.
  newStream: () => Promise<{ id: string; orgId: string; provider: string }>;
  deleteStream: (streamId: string) => Promise<void>;
  // In write order.
  rows: (streamId: string) => Promise<TStoredStreamDeliveryRow[]>;
  // Moves a row in time, or into a state only another worker could have put it in.
  patch: (
    id: string,
    values: Partial<Pick<TStoredStreamDeliveryRow, "status" | "attempts" | "nextRetryAt" | "lockedAt">> & {
      updatedAt?: Date;
    }
  ) => Promise<void>;
};

type TSetup = () => Promise<TStreamDeliveryStoreHarness>;

const HOUR_MS = 60 * 60_000;
const STALE_AFTER_MS = 10 * 60_000;

const delivery = (stream: { id: string; orgId: string }, payloadId = randomUUID()): TNewStreamDelivery => ({
  streamId: stream.id,
  orgId: stream.orgId,
  payload: { id: payloadId, createdAt: "2026-11-19T10:00:00.000Z", eventType: "contract.event" }
});

const deliveries = (stream: { id: string; orgId: string }, count: number) =>
  Array.from({ length: count }, () => delivery(stream));

const settle = async (harness: TStreamDeliveryStoreHarness, claimed: StreamDelivery[]) =>
  harness.transaction((store) => store.saveOutcomes(claimed));

export const describeStreamDeliveryStoreContract = (name: string, setup: TSetup) => {
  describe(`${name} stream delivery contract`, () => {
    test("should skip a payload the stream already holds, even once delivered, and keep it for another stream", async () => {
      // Setup
      const harness = await setup();
      const [stream, other] = [await harness.newStream(), await harness.newStream()];
      const payloadId = randomUUID();
      await harness.transaction((store) => store.insertMany([delivery(stream, payloadId), delivery(stream)]));
      const claimed = await harness.transaction((store) => store.claimBatch(stream.id, 10));
      claimed.forEach((item) => item.markDelivered());
      await settle(harness, claimed);

      // Action
      await harness.transaction((store) => store.insertMany([delivery(stream, payloadId), delivery(other, payloadId)]));

      // Assert
      const stored = await harness.rows(stream.id);
      expect(stored).toHaveLength(2);
      expect(stored.every((row) => row.status === StreamDeliveryStatus.Delivered)).toBe(true);
      expect(await harness.rows(other.id)).toMatchObject([{ auditLogId: payloadId, status: "pending", attempts: 0 }]);
    });

    test("should write a batch larger than one chunk", async () => {
      // Setup
      const harness = await setup();
      const stream = await harness.newStream();

      // Action
      await harness.transaction((store) => store.insertMany(deliveries(stream, 1001)));

      // Assert
      expect(await harness.rows(stream.id)).toHaveLength(1001);
    });

    test("should hand each delivery to exactly one concurrent claimer and mark it processing", async () => {
      // Setup
      const harness = await setup();
      const stream = await harness.newStream();
      await harness.transaction((store) => store.insertMany(deliveries(stream, 6)));
      const written = (await harness.rows(stream.id)).map((row) => row.id);

      // Action
      const [a, b] = await Promise.all([
        harness.transaction((store) => store.claimBatch(stream.id, 3)),
        harness.transaction((store) => store.claimBatch(stream.id, 3))
      ]);

      // Assert
      expect([...a, ...b].map((item) => item.id).sort()).toEqual([...written].sort());
      const stored = await harness.rows(stream.id);
      expect(stored.every((row) => row.status === StreamDeliveryStatus.Processing && row.lockedAt)).toBe(true);
      expect(await harness.transaction((store) => store.claimBatch(stream.id, 10))).toEqual([]);
    });

    test("should claim the oldest due first, and nothing in backoff or of another stream", async () => {
      // Setup
      const harness = await setup();
      const [stream, other] = [await harness.newStream(), await harness.newStream()];
      await harness.transaction((store) => store.insertMany([...deliveries(stream, 3), delivery(other)]));
      const [waiting, later, earlier] = await harness.rows(stream.id);
      await harness.patch(waiting.id, {
        status: StreamDeliveryStatus.Retry,
        nextRetryAt: new Date(Date.now() + HOUR_MS)
      });
      await harness.patch(earlier.id, { nextRetryAt: new Date(Date.now() - HOUR_MS) });

      // Action
      const first = await harness.transaction((store) => store.claimBatch(stream.id, 1));
      const rest = await harness.transaction((store) => store.claimBatch(stream.id, 10));

      // Assert
      expect(first.map((item) => item.id)).toEqual([earlier.id]);
      expect(first[0].payload.id).toBe(earlier.auditLogId);
      expect(rest.map((item) => item.id)).toEqual([later.id]);
    });

    test("should keep delivered rows, retry failed ones after a backoff and delete dropped ones", async () => {
      // Setup
      const harness = await setup();
      const stream = await harness.newStream();
      await harness.transaction((store) => store.insertMany(deliveries(stream, 3)));
      await harness.patch((await harness.rows(stream.id))[2].id, { attempts: 4 });
      // A claim's order is not defined, so the rows are told apart by id.
      const [sent, failed, dropped] = (await harness.transaction((store) => store.claimBatch(stream.id, 10))).sort(
        (a, b) => Number(a.id) - Number(b.id)
      );
      sent.markDelivered();
      failed.recordFailedAttempt("upstream failure");
      dropped.recordFailedAttempt("upstream failure");

      // Action
      await settle(harness, [sent, failed, dropped]);

      // Assert
      const stored = await harness.rows(stream.id);
      expect(stored.map((row) => row.id)).toEqual([sent.id, failed.id]);
      expect(stored[0]).toMatchObject({ status: StreamDeliveryStatus.Delivered, lockedAt: null });
      expect(stored[1]).toMatchObject({ status: StreamDeliveryStatus.Retry, attempts: 1, lockedAt: null });
      expect(stored[1].nextRetryAt.getTime()).toBeGreaterThan(Date.now() + 20_000);
      expect(await harness.transaction((store) => store.claimBatch(stream.id, 10))).toEqual([]);
    });

    test("should hand an expired claim back at once with an attempt spent", async () => {
      // Setup
      const harness = await setup();
      const stream = await harness.newStream();
      await harness.transaction((store) => store.insertMany(deliveries(stream, 2)));
      const [stale] = await harness.transaction((store) => store.claimBatch(stream.id, 10));
      await harness.patch(stale.id, { lockedAt: new Date(Date.now() - STALE_AFTER_MS - HOUR_MS) });

      // Action
      const expired = await harness.transaction(async (store) => {
        const locked = (await store.lockStaleClaims({ thresholdMs: STALE_AFTER_MS, limit: 100 })).filter(
          (item) => item.streamId === stream.id
        );
        locked.forEach((item) => item.expireClaim());
        await store.saveOutcomes(locked);
        return locked;
      });

      // Assert
      expect(expired.map((item) => item.id)).toEqual([stale.id]);
      const reclaimed = await harness.transaction((store) => store.claimBatch(stream.id, 10));
      expect(reclaimed.map((item) => item.id)).toEqual([stale.id]);
      expect(reclaimed[0].attempts).toBe(1);
    });

    test("should list only existing streams with a delivery due", async () => {
      // Setup
      const harness = await setup();
      const [due, waiting, deleted] = [await harness.newStream(), await harness.newStream(), await harness.newStream()];
      await harness.transaction((store) => store.insertMany([delivery(due), delivery(waiting), delivery(deleted)]));
      const [backingOff] = await harness.rows(waiting.id);
      await harness.patch(backingOff.id, {
        status: StreamDeliveryStatus.Retry,
        nextRetryAt: new Date(Date.now() + HOUR_MS)
      });
      await harness.deleteStream(deleted.id);

      // Action
      const overdue = await harness.store.findStreamsWithOverdueDeliveries();

      // Assert
      const mine = overdue.filter((row) => [due.id, waiting.id, deleted.id].includes(row.streamId));
      expect(mine).toEqual([{ streamId: due.id, orgId: due.orgId, provider: due.provider }]);
    });

    test("should delete delivered rows past the retention, a batch at a time", async () => {
      // Setup
      const harness = await setup();
      const stream = await harness.newStream();
      await harness.transaction((store) => store.insertMany(deliveries(stream, 4)));
      const claimed = await harness.transaction((store) => store.claimBatch(stream.id, 3));
      claimed.forEach((item) => item.markDelivered());
      await settle(harness, claimed);
      const [oldest, old, recent, pending] = await harness.rows(stream.id);
      await harness.patch(oldest.id, { updatedAt: new Date(Date.now() - HOUR_MS) });
      await harness.patch(old.id, { updatedAt: new Date(Date.now() - HOUR_MS) });
      await harness.patch(pending.id, { updatedAt: new Date(Date.now() - HOUR_MS) });

      // Action
      const first = await harness.store.deleteDeliveredOlderThan({ retentionMs: 15 * 60_000, batchSize: 1 });
      const second = await harness.store.deleteDeliveredOlderThan({ retentionMs: 15 * 60_000, batchSize: 10 });

      // Assert
      expect([first, second]).toEqual([1, 1]);
      expect((await harness.rows(stream.id)).map((row) => row.id)).toEqual([recent.id, pending.id]);
    });

    test("should delete a deleted stream's rows, a batch at a time, and keep a live stream's", async () => {
      // Setup
      const harness = await setup();
      const [live, gone] = [await harness.newStream(), await harness.newStream()];
      await harness.transaction((store) => store.insertMany([...deliveries(live, 2), ...deliveries(gone, 3)]));
      await harness.deleteStream(gone.id);

      // Action
      const first = await harness.transaction((store) => store.deleteOrphanedBatch(2));
      const second = await harness.transaction((store) => store.deleteOrphanedBatch(10));

      // Assert
      expect([first, second]).toEqual([2, 1]);
      expect(await harness.rows(gone.id)).toEqual([]);
      expect(await harness.rows(live.id)).toHaveLength(2);
    });
  });
};
