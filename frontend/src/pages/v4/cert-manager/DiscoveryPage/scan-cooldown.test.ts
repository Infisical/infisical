// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { withManualScanTime } from "@app/hooks/api/pkiDiscovery/manual-scan";
import { PkiDiscoveryScanStatus } from "@app/hooks/api/pkiDiscovery/types";

import {
  OTHER_SCAN_RUNNING_REASON,
  runScanBlockedReason,
  type RunScanSubject,
  SCAN_PAUSED_REASON,
  SCAN_RUNNING_REASON,
  SCAN_STARTING_REASON,
  scanCooldownReason,
  useRunScanBlockedReason
} from "./scan-cooldown";

const now = new Date("2026-12-21T12:00:00Z").getTime();
const HOUR_MS = 60 * 60 * 1000;
const inHours = (hours: number) => now + hours * HOUR_MS;
const COOLDOWN = /^This job completed a scan less than 24 hours ago\./;

const job = (extra: Partial<RunScanSubject> = {}): RunScanSubject => ({
  isActive: true,
  lastScanStatus: PkiDiscoveryScanStatus.Completed,
  manualScanAvailableAt: null,
  otherScanInFlight: false,
  ...extra
});
const allowed = { isStarting: false };

describe("withManualScanTime", () => {
  it("counts the server's wait from when the response arrived", () => {
    expect(withManualScanTime({ manualScanAvailableInSeconds: 3600 }, now)).toEqual({
      manualScanAvailableInSeconds: 3600,
      manualScanAvailableAt: inHours(1)
    });
  });

  it("has no time when there is no wait", () => {
    expect(
      withManualScanTime({ manualScanAvailableInSeconds: null }, now).manualScanAvailableAt
    ).toBeNull();
  });
});

describe("scanCooldownReason", () => {
  it("names when the next manual scan is possible", () => {
    expect(scanCooldownReason({ manualScanAvailableAt: inHours(21) }, now)).toMatch(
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
      expect(scanCooldownReason({ manualScanAvailableAt: inHours(21) }, now)).toBe(
        "This job completed a scan less than 24 hours ago. You can run a manual scan again after Dec 22, 2026, 1:00 AM PST."
      );
    });

    it("rounds the time up to the minute, as the server's refusal does", () => {
      expect(scanCooldownReason({ manualScanAvailableAt: inHours(21) + 1 }, now)).toContain(
        "Dec 22, 2026, 1:01 AM PST."
      );
    });
  });

  it("gives no reason when a scan is allowed", () => {
    expect(scanCooldownReason({ manualScanAvailableAt: null }, now)).toBeUndefined();
    expect(scanCooldownReason({ manualScanAvailableAt: now }, now)).toBeUndefined();
  });
});

describe("runScanBlockedReason", () => {
  it("offers Run scan on an idle active job whose cooldown has passed", () => {
    expect(runScanBlockedReason(job(), allowed, now)).toBeUndefined();
  });

  it("gives the role's reason first", () => {
    expect(
      runScanBlockedReason(
        job({ isActive: false }),
        { permissionReason: "Your role doesn't allow this", isStarting: false },
        now
      )
    ).toBe("Your role doesn't allow this");
  });

  it("refuses a paused job, even while its scan runs", () => {
    expect(
      runScanBlockedReason(
        job({ isActive: false, lastScanStatus: PkiDiscoveryScanStatus.Running }),
        allowed,
        now
      )
    ).toBe(SCAN_PAUSED_REASON);
  });

  it("refuses a job whose own scan is pending or running", () => {
    expect(
      runScanBlockedReason(job({ lastScanStatus: PkiDiscoveryScanStatus.Pending }), allowed, now)
    ).toBe(SCAN_RUNNING_REASON);
    expect(
      runScanBlockedReason(job({ lastScanStatus: PkiDiscoveryScanStatus.Running }), allowed, now)
    ).toBe(SCAN_RUNNING_REASON);
  });

  it("takes the job's own scan from the primary's scanInFlight over the replica's status", () => {
    expect(
      runScanBlockedReason(
        job({ lastScanStatus: PkiDiscoveryScanStatus.Completed, scanInFlight: true }),
        allowed,
        now
      )
    ).toBe(SCAN_RUNNING_REASON);
    expect(
      runScanBlockedReason(
        job({ lastScanStatus: PkiDiscoveryScanStatus.Running, scanInFlight: false }),
        allowed,
        now
      )
    ).toBeUndefined();
  });

  it("refuses a job while another discovery job is scanning, with the server's text", () => {
    expect(runScanBlockedReason(job({ otherScanInFlight: true }), allowed, now)).toBe(
      "Another discovery job is running or waiting to start a scan. Wait for it to finish, then try again."
    );
    expect(OTHER_SCAN_RUNNING_REASON).toBe(
      "Another discovery job is running or waiting to start a scan. Wait for it to finish, then try again."
    );
  });

  it("gives the cooldown before a running scan, in the server's order", () => {
    expect(
      runScanBlockedReason(
        job({ manualScanAvailableAt: inHours(23), lastScanStatus: PkiDiscoveryScanStatus.Running }),
        allowed,
        now
      )
    ).toMatch(COOLDOWN);
  });

  it("refuses every job while a Run scan request is in flight", () => {
    expect(runScanBlockedReason(job(), { isStarting: true }, now)).toBe(SCAN_STARTING_REASON);
  });
});

describe("useRunScanBlockedReason", () => {
  const jobs = [
    job({ manualScanAvailableAt: inHours(21) }),
    job({ manualScanAvailableAt: inHours(23) })
  ];

  beforeEach(() => {
    vi.useFakeTimers({ now });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const renderReasons = (rows: RunScanSubject[] = jobs) => {
    const seen: { reasons: (string | undefined)[] } = { reasons: [] };
    const Probe = () => {
      const reason = useRunScanBlockedReason(rows, allowed);
      seen.reasons = rows.map(reason);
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
