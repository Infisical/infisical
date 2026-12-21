import { describe, expect, it } from "vitest";

import {
  getPkiDiscoveryListRefetchInterval,
  getPkiDiscoveryRefetchInterval,
  SCAN_IDLE_POLL_MS,
  SCAN_IN_FLIGHT_POLL_MS
} from "./polling";
import { PkiDiscoveryScanStatus } from "./types";

const MINUTE_MS = 60 * 1000;
const now = new Date("2026-12-21T12:00:00Z").getTime();

const job = (
  lastScanStatus: PkiDiscoveryScanStatus | null,
  extra: { scanInFlight?: boolean; projectScanInFlight?: boolean } = {}
) => ({ lastScanStatus, projectScanInFlight: false, ...extra });

const list = (...discoveries: ReturnType<typeof job>[]) => ({ discoveries });

describe("jobs list polling", () => {
  it("polls while a job on the page is pending or running", () => {
    expect(
      getPkiDiscoveryListRefetchInterval(
        list(job(PkiDiscoveryScanStatus.Completed), job(PkiDiscoveryScanStatus.Pending)),
        {},
        now
      )
    ).toBe(SCAN_IN_FLIGHT_POLL_MS);
  });

  it("polls while a job on another page holds the project's scan", () => {
    expect(
      getPkiDiscoveryListRefetchInterval(
        list(job(PkiDiscoveryScanStatus.Completed, { projectScanInFlight: true })),
        {},
        now
      )
    ).toBe(SCAN_IN_FLIGHT_POLL_MS);
  });

  it("keeps polling a single job whose scan the primary says is in flight while the replica still shows it done", () => {
    expect(
      getPkiDiscoveryListRefetchInterval(
        list(job(PkiDiscoveryScanStatus.Completed, { scanInFlight: true })),
        {},
        now
      )
    ).toBe(SCAN_IN_FLIGHT_POLL_MS);
  });

  it("trusts the primary's answer that a scan ended over a lagging Running status", () => {
    expect(
      getPkiDiscoveryListRefetchInterval(
        list(job(PkiDiscoveryScanStatus.Running, { scanInFlight: false })),
        {},
        now
      )
    ).toBe(false);
  });

  it("stops once no scan is in flight", () => {
    expect(
      getPkiDiscoveryListRefetchInterval(
        list(job(PkiDiscoveryScanStatus.Completed), job(PkiDiscoveryScanStatus.Failed), job(null)),
        {},
        now
      )
    ).toBe(false);
    expect(getPkiDiscoveryListRefetchInterval(undefined, {}, now)).toBe(false);
  });

  it("backs off to the idle interval once a scan has stayed in flight for five minutes, and starts fast again for the next scan", () => {
    const query = {};
    const running = list(job(PkiDiscoveryScanStatus.Running));
    expect(getPkiDiscoveryListRefetchInterval(running, query, now)).toBe(SCAN_IN_FLIGHT_POLL_MS);
    expect(getPkiDiscoveryListRefetchInterval(running, query, now + 5 * MINUTE_MS - 1)).toBe(
      SCAN_IN_FLIGHT_POLL_MS
    );
    expect(getPkiDiscoveryListRefetchInterval(running, query, now + 5 * MINUTE_MS)).toBe(
      SCAN_IDLE_POLL_MS
    );

    const done = list(job(PkiDiscoveryScanStatus.Completed));
    expect(getPkiDiscoveryListRefetchInterval(done, query, now + 6 * MINUTE_MS)).toBe(false);
    expect(getPkiDiscoveryListRefetchInterval(running, query, now + 7 * MINUTE_MS)).toBe(
      SCAN_IN_FLIGHT_POLL_MS
    );
  });
});

describe("job page polling", () => {
  it("polls fast while this job or another job in the project is scanning", () => {
    expect(getPkiDiscoveryRefetchInterval(job(PkiDiscoveryScanStatus.Running), {}, now)).toBe(
      SCAN_IN_FLIGHT_POLL_MS
    );
    expect(
      getPkiDiscoveryRefetchInterval(
        job(PkiDiscoveryScanStatus.Completed, { scanInFlight: true }),
        {},
        now
      )
    ).toBe(SCAN_IN_FLIGHT_POLL_MS);
    expect(
      getPkiDiscoveryRefetchInterval(
        job(PkiDiscoveryScanStatus.Completed, { projectScanInFlight: true }),
        {},
        now
      )
    ).toBe(SCAN_IN_FLIGHT_POLL_MS);
  });

  it("falls back to the idle poll otherwise, and for a scan stuck for five minutes", () => {
    expect(getPkiDiscoveryRefetchInterval(job(PkiDiscoveryScanStatus.Completed), {}, now)).toBe(
      SCAN_IDLE_POLL_MS
    );
    expect(getPkiDiscoveryRefetchInterval(undefined, {}, now)).toBe(SCAN_IDLE_POLL_MS);
    const query = {};
    const stuck = job(PkiDiscoveryScanStatus.Pending);
    getPkiDiscoveryRefetchInterval(stuck, query, now);
    expect(getPkiDiscoveryRefetchInterval(stuck, query, now + 5 * MINUTE_MS)).toBe(
      SCAN_IDLE_POLL_MS
    );
  });
});
