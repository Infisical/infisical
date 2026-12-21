import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { manualScanAvailableAt, scanCooldownReason } from "./scan-cooldown";

const now = new Date("2026-12-21T12:00:00Z").getTime();
const hoursAgo = (hours: number) => new Date(now - hours * 60 * 60 * 1000).toISOString();

describe("manualScanAvailableAt", () => {
  it("refuses a manual scan within 24 hours of the last completed scan", () => {
    expect(manualScanAvailableAt({ lastScannedAt: hoursAgo(3) }, now)?.toISOString()).toBe(
      "2026-12-22T09:00:00.000Z"
    );
  });

  it("rounds the time up to the minute, as the server's refusal does", () => {
    const lastScannedAt = new Date(now - 60 * 60 * 1000 + 15_000).toISOString();
    expect(manualScanAvailableAt({ lastScannedAt }, now)?.toISOString()).toBe(
      "2026-12-22T11:01:00.000Z"
    );
  });

  it("allows a manual scan once 24 hours have passed", () => {
    expect(manualScanAvailableAt({ lastScannedAt: hoursAgo(24) }, now)).toBeUndefined();
  });

  it("allows a job that has never completed a scan", () => {
    expect(manualScanAvailableAt({ lastScannedAt: null }, now)).toBeUndefined();
  });
});

describe("scanCooldownReason", () => {
  it("names when the next manual scan is possible", () => {
    expect(scanCooldownReason({ lastScannedAt: hoursAgo(3) }, now)).toMatch(
      /^This job completed a scan less than 24 hours ago\. You can run a manual scan again after .+\.$/
    );
  });

  describe("in the viewer's time zone", () => {
    beforeEach(() => {
      vi.stubEnv("TZ", "America/Los_Angeles");
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("gives the local time with the zone's short name", () => {
      expect(scanCooldownReason({ lastScannedAt: hoursAgo(3) }, now)).toBe(
        "This job completed a scan less than 24 hours ago. You can run a manual scan again after Dec 22, 2026, 1:00 AM PST."
      );
    });
  });

  it("gives no reason when a scan is allowed", () => {
    expect(scanCooldownReason({ lastScannedAt: hoursAgo(25) }, now)).toBeUndefined();
  });
});
