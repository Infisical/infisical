import { describe, expect, it } from "vitest";

import {
  getPkiDiscoveryListRefetchInterval,
  getPkiDiscoveryRefetchInterval,
  SCAN_IDLE_POLL_MS,
  SCAN_IN_FLIGHT_POLL_MS
} from "./polling";
import { PkiDiscoveryScanStatus } from "./types";

const job = (lastScanStatus: PkiDiscoveryScanStatus | null, projectScanInFlight = false) => ({
  lastScanStatus,
  projectScanInFlight
});

describe("jobs list polling", () => {
  it("polls while a job on the page is pending or running", () => {
    expect(
      getPkiDiscoveryListRefetchInterval({
        discoveries: [job(PkiDiscoveryScanStatus.Completed), job(PkiDiscoveryScanStatus.Pending)]
      })
    ).toBe(SCAN_IN_FLIGHT_POLL_MS);
    expect(
      getPkiDiscoveryListRefetchInterval({ discoveries: [job(PkiDiscoveryScanStatus.Running)] })
    ).toBe(SCAN_IN_FLIGHT_POLL_MS);
  });

  it("polls while a job on another page holds the project's scan", () => {
    expect(
      getPkiDiscoveryListRefetchInterval({
        discoveries: [job(PkiDiscoveryScanStatus.Completed, true)]
      })
    ).toBe(SCAN_IN_FLIGHT_POLL_MS);
  });

  it("stops once no scan is in flight", () => {
    expect(
      getPkiDiscoveryListRefetchInterval({
        discoveries: [
          job(PkiDiscoveryScanStatus.Completed),
          job(PkiDiscoveryScanStatus.Failed),
          job(null)
        ]
      })
    ).toBe(false);
    expect(getPkiDiscoveryListRefetchInterval(undefined)).toBe(false);
  });
});

describe("job page polling", () => {
  it("polls fast while this job or another job in the project is scanning", () => {
    expect(getPkiDiscoveryRefetchInterval(job(PkiDiscoveryScanStatus.Running))).toBe(
      SCAN_IN_FLIGHT_POLL_MS
    );
    expect(getPkiDiscoveryRefetchInterval(job(PkiDiscoveryScanStatus.Completed, true))).toBe(
      SCAN_IN_FLIGHT_POLL_MS
    );
  });

  it("falls back to the idle poll otherwise", () => {
    expect(getPkiDiscoveryRefetchInterval(job(PkiDiscoveryScanStatus.Completed))).toBe(
      SCAN_IDLE_POLL_MS
    );
    expect(getPkiDiscoveryRefetchInterval(undefined)).toBe(SCAN_IDLE_POLL_MS);
  });
});
