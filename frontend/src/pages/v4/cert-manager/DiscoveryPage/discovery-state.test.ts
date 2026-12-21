import { describe, expect, it } from "vitest";

import { PkiDiscoveryScanStatus } from "@app/hooks/api/pkiDiscovery/types";

import { discoveryStatus } from "./discovery-state";
import { runScanBlockedReason } from "./scan-cooldown";

const job = (
  isActive: boolean,
  lastScanStatus: PkiDiscoveryScanStatus | null,
  extra: { scanInFlight?: boolean; lastScannedAt?: string | null } = {}
) => ({
  isActive,
  lastScanStatus,
  lastScanMessage: null,
  lastScannedAt: null,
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

  it("shows an error, not Running or Pending, when the server no longer counts the scan as in flight", () => {
    [PkiDiscoveryScanStatus.Pending, PkiDiscoveryScanStatus.Running].forEach((status) => {
      const lost = { scanInFlight: false, lastScannedAt: "2026-12-01T10:00:00Z" };
      expect(discoveryStatus(job(true, status, lost))).toEqual({
        tone: "bad",
        label: "Error",
        reason: "The last scan stopped before it finished"
      });
      expect(discoveryStatus(job(false, status, lost)).label).toBe("Paused");
      expect(
        runScanBlockedReason(
          { ...job(true, status, lost), projectScanInFlight: false },
          { isStarting: false }
        )
      ).toBe(undefined);
    });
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
