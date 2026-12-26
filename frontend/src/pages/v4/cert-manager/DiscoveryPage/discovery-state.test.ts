import { describe, expect, it } from "vitest";

import { PkiDiscoveryScanStatus } from "@app/hooks/api/pkiDiscovery/types";

import { discoveryStatus } from "./discovery-state";

const job = (
  isActive: boolean,
  lastScanStatus: PkiDiscoveryScanStatus | null,
  extra: { scanInFlight?: boolean } = {}
) => ({
  isActive,
  lastScanStatus,
  lastScanMessage: null,
  ...extra
});

describe("discoveryStatus", () => {
  it("shows a paused job's pending or running scan instead of Paused", () => {
    expect(discoveryStatus(job(false, PkiDiscoveryScanStatus.Pending)).label).toBe("Pending");
    expect(discoveryStatus(job(false, PkiDiscoveryScanStatus.Running)).label).toBe("Running");
  });

  it("shows Paused for a paused job with no scan in flight", () => {
    expect(discoveryStatus(job(false, PkiDiscoveryScanStatus.Completed)).label).toBe("Paused");
    expect(discoveryStatus(job(false, PkiDiscoveryScanStatus.Failed)).label).toBe("Paused");
    expect(discoveryStatus(job(false, null)).label).toBe("Paused");
  });

  it("shows Pending when the primary says the job's scan is in flight and the replica still shows it finished", () => {
    expect(
      discoveryStatus(job(true, PkiDiscoveryScanStatus.Completed, { scanInFlight: true })).label
    ).toBe("Pending");
    expect(
      discoveryStatus(job(false, PkiDiscoveryScanStatus.Failed, { scanInFlight: true })).label
    ).toBe("Pending");
    expect(
      discoveryStatus(job(true, PkiDiscoveryScanStatus.Running, { scanInFlight: true })).label
    ).toBe("Running");
  });

  it("shows the server's reason for a failed scan, such as one that was lost", () => {
    const lost = {
      ...job(true, PkiDiscoveryScanStatus.Failed, { scanInFlight: false }),
      lastScanMessage: "The last scan stopped before it finished"
    };
    expect(discoveryStatus(lost)).toEqual({
      tone: "bad",
      label: "Error",
      reason: "The last scan stopped before it finished"
    });
    expect(discoveryStatus({ ...lost, isActive: false }).label).toBe("Paused");
  });

  it("shows the last scan of an active job", () => {
    expect(discoveryStatus(job(true, PkiDiscoveryScanStatus.Completed)).label).toBe("Active");
    expect(discoveryStatus(job(true, PkiDiscoveryScanStatus.Failed)).label).toBe("Error");
    expect(discoveryStatus(job(true, null)).label).toBe("Not run");
    expect(
      discoveryStatus({
        ...job(true, PkiDiscoveryScanStatus.Completed),
        lastScanMessage: "Skipped eu-west-1"
      })
    ).toEqual({ tone: "warn", label: "Warning", reason: "Skipped eu-west-1" });
  });
});
