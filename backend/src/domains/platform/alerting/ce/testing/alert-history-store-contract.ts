import { AlertHistoryEntry } from "../models/alert-history-entry";
import { AlertChannelType, AlertRunStatus } from "../models/enums";
import { TAlertHistoryStore } from "../services/dependencies";

export type TAlertHistoryStoreHarness = {
  store: TAlertHistoryStore;
  newAlertId: () => Promise<string>;
  newChannelId: () => Promise<string>;
  // The store never writes triggeredAt, so a case that needs an older run moves it here.
  backdate: (entryId: string, triggeredAt: Date) => Promise<void>;
  entryIds: (alertId: string) => Promise<string[]>;
};

type TSetup = () => Promise<TAlertHistoryStoreHarness>;

const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS);

const delivery = (targetId: string, channelId: string, status = AlertRunStatus.Success) => ({
  targetId,
  channelId,
  channelType: AlertChannelType.Email,
  status
});

const sorted = <T>(values: T[], key: (value: T) => string) => [...values].sort((a, b) => key(a).localeCompare(key(b)));

export const describeAlertHistoryStoreContract = (name: string, setup: TSetup) => {
  describe(`${name} alert history contract`, () => {
    const record = async (
      harness: TAlertHistoryStoreHarness,
      input: {
        alertId: string;
        deliveries: ReturnType<typeof delivery>[];
        eventId?: string | null;
        status?: AlertRunStatus;
        at?: Date;
      }
    ) => {
      const entry = AlertHistoryEntry.create({
        alertId: input.alertId,
        eventId: input.eventId,
        status: input.status ?? AlertRunStatus.Success,
        deliveries: input.deliveries
      });
      await harness.store.create(entry);
      if (input.at) await harness.backdate(entry.id, input.at);
      return entry;
    };

    describe("listRecentlyAlertedTargets", () => {
      test("should only count successful deliveries of the asked targets since the cutoff", async () => {
        // Setup
        const harness = await setup();
        const alertId = await harness.newAlertId();
        const channelId = await harness.newChannelId();
        await record(harness, {
          alertId,
          deliveries: [delivery("t1", channelId), delivery("t2", channelId, AlertRunStatus.Failed)]
        });
        await record(harness, { alertId, deliveries: [delivery("t3", channelId)] });

        // Action
        const found = await harness.store.listRecentlyAlertedTargets({
          alertId,
          targetIds: ["t1", "t2"],
          since: hoursAgo(24)
        });

        // Assert
        expect(found).toEqual([{ channelId, targetId: "t1" }]);
      });

      test("should keep each channel apart and return a pair once", async () => {
        // Setup
        const harness = await setup();
        const alertId = await harness.newAlertId();
        const first = await harness.newChannelId();
        const second = await harness.newChannelId();
        await record(harness, { alertId, deliveries: [delivery("t1", first)] });
        await record(harness, { alertId, deliveries: [delivery("t1", first), delivery("t1", second)] });

        // Action
        const found = await harness.store.listRecentlyAlertedTargets({
          alertId,
          targetIds: ["t1"],
          since: hoursAgo(24)
        });

        // Assert
        expect(sorted(found, (row) => row.channelId)).toEqual(
          sorted(
            [
              { channelId: first, targetId: "t1" },
              { channelId: second, targetId: "t1" }
            ],
            (row) => row.channelId
          )
        );
      });

      test("should ignore runs before the cutoff and runs of other alerts", async () => {
        // Setup
        const harness = await setup();
        const alertId = await harness.newAlertId();
        const otherAlertId = await harness.newAlertId();
        const channelId = await harness.newChannelId();
        await record(harness, { alertId, deliveries: [delivery("old", channelId)], at: hoursAgo(48) });
        await record(harness, { alertId: otherAlertId, deliveries: [delivery("other", channelId)] });

        // Action
        const found = await harness.store.listRecentlyAlertedTargets({
          alertId,
          targetIds: ["old", "other"],
          since: hoursAgo(24)
        });

        // Assert
        expect(found).toEqual([]);
      });

      test("should return nothing for an empty target list", async () => {
        // Setup
        const harness = await setup();
        const alertId = await harness.newAlertId();

        // Action
        const found = await harness.store.listRecentlyAlertedTargets({ alertId, targetIds: [], since: hoursAgo(24) });

        // Assert
        expect(found).toEqual([]);
      });
    });

    describe("listDeliveredChannelIdsForEvent", () => {
      test("should return the channels that delivered the event successfully", async () => {
        // Setup
        const harness = await setup();
        const alertId = await harness.newAlertId();
        const delivered = await harness.newChannelId();
        const failed = await harness.newChannelId();
        await record(harness, {
          alertId,
          eventId: "42",
          deliveries: [
            delivery("t1", delivered),
            delivery("t2", delivered),
            delivery("t1", failed, AlertRunStatus.Failed)
          ]
        });
        await record(harness, { alertId, eventId: "43", deliveries: [delivery("t1", failed)] });

        // Action
        const found = await harness.store.listDeliveredChannelIdsForEvent({ alertId, eventId: "42" });

        // Assert
        expect(found).toEqual([delivered]);
      });

      test("should return nothing for an event no run carries", async () => {
        // Setup
        const harness = await setup();
        const alertId = await harness.newAlertId();
        const channelId = await harness.newChannelId();
        await record(harness, { alertId, deliveries: [delivery("t1", channelId)] });

        // Action
        const found = await harness.store.listDeliveredChannelIdsForEvent({ alertId, eventId: "42" });

        // Assert
        expect(found).toEqual([]);
      });
    });

    describe("listDeliveredTargets", () => {
      const SCANNED = ["both", "one", "half", "stale", "split", "extra", "other"];

      const setupScan = async () => {
        const harness = await setup();
        const alertId = await harness.newAlertId();
        const first = await harness.newChannelId();
        const second = await harness.newChannelId();
        return { harness, alertId, first, second, channelIds: [first, second] };
      };

      test("should list a target delivered on every channel, with its latest delivery", async () => {
        // Setup
        const { harness, alertId, first, second, channelIds } = await setupScan();
        await record(harness, {
          alertId,
          deliveries: [delivery("both", first), delivery("both", second)],
          at: hoursAgo(5)
        });
        await record(harness, { alertId, deliveries: [delivery("both", first)], at: hoursAgo(2) });

        // Action
        const found = await harness.store.listDeliveredTargets({
          alertId,
          channelIds,
          since: hoursAgo(24),
          targetIds: SCANNED
        });

        // Assert
        expect(found).toHaveLength(1);
        expect(found[0].targetId).toBe("both");
        expect(Math.abs(found[0].lastDeliveredAt.getTime() - hoursAgo(2).getTime())).toBeLessThan(5_000);
        expect(found[0].deliveredOnEveryChannelSince).toBe(true);
      });

      test("should leave out a target delivered on only some channels", async () => {
        // Setup
        const { harness, alertId, first, channelIds } = await setupScan();
        await record(harness, { alertId, deliveries: [delivery("one", first)] });

        // Action
        const found = await harness.store.listDeliveredTargets({
          alertId,
          channelIds,
          since: hoursAgo(24),
          targetIds: SCANNED
        });

        // Assert
        expect(found).toEqual([]);
      });

      test("should not count a failed delivery toward a channel", async () => {
        // Setup
        const { harness, alertId, first, second, channelIds } = await setupScan();
        await record(harness, {
          alertId,
          deliveries: [delivery("half", first), delivery("half", second, AlertRunStatus.Failed)]
        });

        // Action
        const found = await harness.store.listDeliveredTargets({
          alertId,
          channelIds,
          since: hoursAgo(24),
          targetIds: SCANNED
        });

        // Assert
        expect(found).toEqual([]);
      });

      test("should flag a target whose deliveries were not all since the cutoff", async () => {
        // Setup
        const { harness, alertId, first, second, channelIds } = await setupScan();
        await record(harness, {
          alertId,
          deliveries: [delivery("stale", first), delivery("stale", second)],
          at: hoursAgo(48)
        });
        await record(harness, { alertId, deliveries: [delivery("stale", first)], at: hoursAgo(1) });

        // Action
        const found = await harness.store.listDeliveredTargets({
          alertId,
          channelIds,
          since: hoursAgo(24),
          targetIds: SCANNED
        });

        // Assert
        expect(found).toHaveLength(1);
        expect(found[0].targetId).toBe("stale");
        expect(found[0].deliveredOnEveryChannelSince).toBe(false);
      });

      test("should count channels delivered in different runs toward the cutoff", async () => {
        // Setup
        const { harness, alertId, first, second, channelIds } = await setupScan();
        await record(harness, { alertId, deliveries: [delivery("split", first)], at: hoursAgo(3) });
        await record(harness, { alertId, deliveries: [delivery("split", second)], at: hoursAgo(1) });

        // Action
        const found = await harness.store.listDeliveredTargets({
          alertId,
          channelIds,
          since: hoursAgo(24),
          targetIds: SCANNED
        });

        // Assert
        expect(found).toHaveLength(1);
        expect(found[0].deliveredOnEveryChannelSince).toBe(true);
      });

      test("should ignore channels that were not asked about and other alerts", async () => {
        // Setup
        const { harness, alertId, first, second, channelIds } = await setupScan();
        const extra = await harness.newChannelId();
        const otherAlertId = await harness.newAlertId();
        await record(harness, { alertId, deliveries: [delivery("extra", first), delivery("extra", extra)] });
        await record(harness, {
          alertId: otherAlertId,
          deliveries: [delivery("other", first), delivery("other", second)]
        });

        // Action
        const found = await harness.store.listDeliveredTargets({
          alertId,
          channelIds,
          since: hoursAgo(24),
          targetIds: SCANNED
        });

        // Assert
        expect(found).toEqual([]);
      });

      test("should list only the targets asked about", async () => {
        // Setup
        const { harness, alertId, first, second, channelIds } = await setupScan();
        await record(harness, {
          alertId,
          deliveries: [
            delivery("asked", first),
            delivery("asked", second),
            delivery("unasked", first),
            delivery("unasked", second)
          ]
        });

        // Action
        const found = await harness.store.listDeliveredTargets({
          alertId,
          channelIds,
          since: hoursAgo(24),
          targetIds: ["asked"]
        });
        const none = await harness.store.listDeliveredTargets({
          alertId,
          channelIds,
          since: hoursAgo(24),
          targetIds: []
        });

        // Assert
        expect(found.map((target) => target.targetId)).toEqual(["asked"]);
        expect(none).toEqual([]);
      });

      test("should return nothing for no channels", async () => {
        // Setup
        const { harness, alertId } = await setupScan();

        // Action
        const found = await harness.store.listDeliveredTargets({
          alertId,
          channelIds: [],
          since: hoursAgo(24),
          targetIds: SCANNED
        });

        // Assert
        expect(found).toEqual([]);
      });
    });

    describe("listLatestRuns", () => {
      test("should return the latest run of each alert", async () => {
        // Setup
        const harness = await setup();
        const alertId = await harness.newAlertId();
        const otherAlertId = await harness.newAlertId();
        const silentAlertId = await harness.newAlertId();
        const channelId = await harness.newChannelId();
        await record(harness, {
          alertId,
          status: AlertRunStatus.Failed,
          deliveries: [delivery("t1", channelId, AlertRunStatus.Failed)],
          at: hoursAgo(5)
        });
        await record(harness, {
          alertId,
          status: AlertRunStatus.Partial,
          deliveries: [delivery("t1", channelId)],
          at: hoursAgo(1)
        });
        await record(harness, { alertId: otherAlertId, deliveries: [delivery("t1", channelId)], at: hoursAgo(9) });

        // Action
        const runs = await harness.store.listLatestRuns([alertId, otherAlertId, silentAlertId]);

        // Assert
        expect(sorted(runs, (run) => run.alertId).map(({ alertId: id, status }) => ({ id, status }))).toEqual(
          sorted(
            [
              { id: alertId, status: AlertRunStatus.Partial },
              { id: otherAlertId, status: AlertRunStatus.Success }
            ],
            (run) => run.id
          )
        );
        const latest = runs.find((run) => run.alertId === alertId);
        expect(Math.abs((latest?.triggeredAt.getTime() ?? 0) - hoursAgo(1).getTime())).toBeLessThan(5_000);
      });

      test("should return nothing for no alerts", async () => {
        // Setup
        const harness = await setup();

        // Action
        const runs = await harness.store.listLatestRuns([]);

        // Assert
        expect(runs).toEqual([]);
      });
    });

    describe("create", () => {
      test("should set triggeredAt itself and accept a run with no deliveries", async () => {
        // Setup
        const harness = await setup();
        const alertId = await harness.newAlertId();
        const entry = AlertHistoryEntry.create({ alertId, status: AlertRunStatus.Failed, deliveries: [] });

        // Action
        await harness.store.create(entry);

        // Assert
        const [run] = await harness.store.listLatestRuns([alertId]);
        expect(run.status).toBe(AlertRunStatus.Failed);
        expect(Math.abs(run.triggeredAt.getTime() - Date.now())).toBeLessThan(60_000);
        expect(await harness.entryIds(alertId)).toEqual([entry.id]);
      });
    });

    describe("deleteBatchOlderThan", () => {
      test("should delete the oldest rows first, up to the limit", async () => {
        // Setup
        const harness = await setup();
        const alertId = await harness.newAlertId();
        const channelId = await harness.newChannelId();
        // The delete is not scoped to one alert, so these dates sit before every other case's rows in a shared database.
        await record(harness, { alertId, deliveries: [delivery("a", channelId)], at: new Date("1990-01-01") });
        await record(harness, { alertId, deliveries: [delivery("b", channelId)], at: new Date("1990-01-02") });
        const newest = await record(harness, {
          alertId,
          deliveries: [delivery("c", channelId)],
          at: new Date("1990-01-05")
        });

        // Action
        const removed = await harness.store.deleteBatchOlderThan(new Date("1990-01-04"), 2);

        // Assert
        expect(removed).toBe(2);
        expect(await harness.entryIds(alertId)).toEqual([newest.id]);
      });

      test("should keep rows at or after the cutoff and report a short final batch", async () => {
        // Setup
        const harness = await setup();
        const alertId = await harness.newAlertId();
        const channelId = await harness.newChannelId();
        await record(harness, { alertId, deliveries: [delivery("a", channelId)], at: new Date("1980-01-01") });
        const recent = await record(harness, { alertId, deliveries: [delivery("b", channelId)] });

        // Action
        const first = await harness.store.deleteBatchOlderThan(new Date("1980-01-02"), 5);
        const second = await harness.store.deleteBatchOlderThan(new Date("1980-01-02"), 5);

        // Assert
        expect(first).toBe(1);
        expect(second).toBe(0);
        expect(await harness.entryIds(alertId)).toEqual([recent.id]);
      });

      test("should delete the deliveries of a deleted run with it", async () => {
        // Setup
        const harness = await setup();
        const alertId = await harness.newAlertId();
        const channelId = await harness.newChannelId();
        await record(harness, { alertId, deliveries: [delivery("gone", channelId)], at: new Date("1970-01-02") });

        // Action
        await harness.store.deleteBatchOlderThan(new Date("1970-01-03"), 5);

        // Assert
        const found = await harness.store.listRecentlyAlertedTargets({
          alertId,
          targetIds: ["gone"],
          since: new Date("1970-01-01")
        });
        expect(found).toEqual([]);
      });
    });
  });
};
