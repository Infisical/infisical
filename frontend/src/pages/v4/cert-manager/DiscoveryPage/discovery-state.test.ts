import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios";
import { describe, expect, it } from "vitest";

import { PkiDiscoveryScanStatus } from "@app/hooks/api/pkiDiscovery/types";

import { discoveryStatus, isDiscoveryMissing } from "./discovery-state";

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

  it("shows the last finished scan when the primary says the scan ended and the replica still shows it running", () => {
    expect(
      discoveryStatus(
        job(true, PkiDiscoveryScanStatus.Running, {
          scanInFlight: false,
          lastScannedAt: "2026-12-21T10:00:00Z"
        })
      ).label
    ).toBe("Active");
    expect(
      discoveryStatus(
        job(false, PkiDiscoveryScanStatus.Pending, {
          scanInFlight: false,
          lastScannedAt: "2026-12-21T10:00:00Z"
        })
      ).label
    ).toBe("Paused");
  });

  it("falls back to the replica's status when nothing better is known", () => {
    expect(
      discoveryStatus(job(true, PkiDiscoveryScanStatus.Running, { scanInFlight: false })).label
    ).toBe("Running");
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

const refusal = (status?: number) =>
  new AxiosError(
    "Request failed",
    status ? "ERR_BAD_REQUEST" : "ERR_NETWORK",
    undefined,
    undefined,
    status
      ? ({
          data: { message: "refused" },
          status,
          statusText: "",
          headers: {},
          config: { headers: new AxiosHeaders() }
        } as AxiosResponse)
      : undefined
  );

describe("isDiscoveryMissing", () => {
  it("treats a 404 or a 403 as a job the viewer can't open", () => {
    expect(isDiscoveryMissing(refusal(404))).toBe(true);
    expect(isDiscoveryMissing(refusal(403))).toBe(true);
  });

  it("treats a network or server failure as a load error to retry", () => {
    expect(isDiscoveryMissing(refusal())).toBe(false);
    expect(isDiscoveryMissing(refusal(500))).toBe(false);
    expect(isDiscoveryMissing(refusal(502))).toBe(false);
  });
});
