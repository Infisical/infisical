import { describe, expect, it } from "vitest";

import { getScanStateRefetchInterval, SCAN_IDLE_POLL_MS, SCAN_IN_FLIGHT_POLL_MS } from "./polling";

const MINUTE_MS = 60 * 1000;
const now = new Date("2026-12-21T12:00:00Z").getTime();

const state = (...inFlightDiscoveryIds: string[]) => ({
  inFlightDiscoveryIds,
  runningDiscoveryIds: [],
  lastFinishedScan: null
});

describe("scan state polling", () => {
  it("polls fast while a scan is in flight, and slowly otherwise", () => {
    expect(getScanStateRefetchInterval(state("job-1"), {}, now)).toBe(SCAN_IN_FLIGHT_POLL_MS);
    expect(getScanStateRefetchInterval(state(), {}, now)).toBe(SCAN_IDLE_POLL_MS);
    expect(getScanStateRefetchInterval(undefined, {}, now)).toBe(SCAN_IDLE_POLL_MS);
  });

  it("backs off once a scan has stayed in flight for five minutes, and starts fast again for the next scan", () => {
    const query = {};
    const scanning = state("job-1");
    expect(getScanStateRefetchInterval(scanning, query, now)).toBe(SCAN_IN_FLIGHT_POLL_MS);
    expect(getScanStateRefetchInterval(scanning, query, now + 5 * MINUTE_MS - 1)).toBe(
      SCAN_IN_FLIGHT_POLL_MS
    );
    expect(getScanStateRefetchInterval(scanning, query, now + 5 * MINUTE_MS)).toBe(
      SCAN_IDLE_POLL_MS
    );
    getScanStateRefetchInterval(state(), query, now + 6 * MINUTE_MS);
    expect(getScanStateRefetchInterval(scanning, query, now + 7 * MINUTE_MS)).toBe(
      SCAN_IN_FLIGHT_POLL_MS
    );
  });
});
