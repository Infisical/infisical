// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { manualScanAvailableAt, scanCooldownReason, useScanCooldownReason } from "./scan-cooldown";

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

describe("useScanCooldownReason", () => {
  const HOUR_MS = 60 * 60 * 1000;
  const jobs = [{ lastScannedAt: hoursAgo(3) }, { lastScannedAt: hoursAgo(1) }];

  beforeEach(() => {
    vi.useFakeTimers({ now });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const renderReasons = () => {
    const seen: { reasons: (string | undefined)[] } = { reasons: [] };
    const Probe = () => {
      const reason = useScanCooldownReason(jobs);
      seen.reasons = jobs.map(reason);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    act(() => root.render(createElement(Probe)));
    return {
      seen,
      rerender: () => act(() => root.render(createElement(Probe))),
      unmount: () => act(() => root.unmount())
    };
  };

  it("enables Run scan on each job once its cooldown passes, with no new data", () => {
    const { seen, unmount } = renderReasons();
    expect(seen.reasons.map(Boolean)).toEqual([true, true]);

    act(() => vi.advanceTimersByTime(21 * HOUR_MS - 1));
    expect(seen.reasons.map(Boolean)).toEqual([true, true]);

    act(() => vi.advanceTimersByTime(1));
    expect(seen.reasons.map(Boolean)).toEqual([false, true]);

    act(() => vi.advanceTimersByTime(2 * HOUR_MS));
    expect(seen.reasons).toEqual([undefined, undefined]);
    unmount();
  });

  // Browser timers don't advance while the machine sleeps, so setSystemTime moves only the wall clock.
  it("enables Run scan on a re-render after the machine slept past the cooldown", () => {
    const { seen, rerender, unmount } = renderReasons();
    vi.setSystemTime(now + 24 * HOUR_MS);
    rerender();
    expect(seen.reasons).toEqual([undefined, undefined]);
    unmount();
  });

  it("enables Run scan when the tab becomes visible after the machine slept past the cooldown", () => {
    const { seen, unmount } = renderReasons();
    vi.setSystemTime(now + 24 * HOUR_MS);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(seen.reasons).toEqual([undefined, undefined]);
    unmount();
  });
});
