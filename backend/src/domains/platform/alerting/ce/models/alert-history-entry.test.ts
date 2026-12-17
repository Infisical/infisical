import { AlertHistoryEntry } from "./alert-history-entry";
import { AlertChannelType, AlertRunStatus } from "./enums";

const deliveries = () => [
  { targetId: "t1", channelId: "c1", channelType: AlertChannelType.Email, status: AlertRunStatus.Success }
];

describe("AlertHistoryEntry", () => {
  test("should create an entry with an id, no event and no trigger time", () => {
    // Action
    const entry = AlertHistoryEntry.create({ alertId: "a1", status: AlertRunStatus.Success, deliveries: deliveries() });

    // Assert
    expect(entry.id).toEqual(expect.any(String));
    expect(entry.eventId).toBeNull();
    expect(entry.triggeredAt).toBeNull();
  });

  test("should keep the event id it was created with", () => {
    // Action
    const entry = AlertHistoryEntry.create({
      alertId: "a1",
      eventId: "42",
      status: AlertRunStatus.Partial,
      deliveries: deliveries()
    });

    // Assert
    expect(entry.eventId).toBe("42");
  });

  test("should round trip through toJSON and restore", () => {
    // Setup
    const entry = AlertHistoryEntry.create({ alertId: "a1", status: AlertRunStatus.Failed, deliveries: deliveries() });

    // Action
    const restored = AlertHistoryEntry.restore(entry.toJSON());

    // Assert
    expect(restored.toJSON()).toEqual(entry.toJSON());
  });

  test("should not let a caller change the deliveries it holds", () => {
    // Setup
    const input = deliveries();
    const entry = AlertHistoryEntry.create({ alertId: "a1", status: AlertRunStatus.Success, deliveries: input });

    // Action
    input[0].targetId = "changed";
    entry.deliveries[0].targetId = "changed";

    // Assert
    expect(entry.deliveries[0].targetId).toBe("t1");
  });
});
