import { AuditLogVolume } from "./audit-log-volume";

describe("AuditLogVolume.warrantsAlertSince", () => {
  test.each([
    ["below the threshold, never alerted", 349_999_999, 0, false],
    ["at the threshold, never alerted", 350_000_000, 0, true],
    ["grown less than the increment since the last alert", 359_999_999, 350_000_000, false],
    ["grown by the increment since the last alert", 360_000_000, 350_000_000, true]
  ])("should answer for a table %s", (_, rowCount, lastAlertedRowCount, expected) => {
    // Action
    const warrants = AuditLogVolume.restore({ rowCount }).warrantsAlertSince(lastAlertedRowCount);

    // Assert
    expect(warrants).toBe(expected);
  });
});
