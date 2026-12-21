import { isAxiosError } from "axios";

import { isOwnScanInFlight, isPkiDiscoveryScanInFlight } from "@app/hooks/api/pkiDiscovery/polling";
import { PkiDiscoveryScanStatus, type TPkiDiscovery } from "@app/hooks/api/pkiDiscovery/types";

type DiscoveryStatus = {
  tone: "ok" | "warn" | "bad" | "info" | "outline";
  label: string;
  reason?: string;
};

// The job's own scan comes from scanInFlight (the primary), the same source as Run scan, so the badge and the button
// agree while a replica lags. When the primary says the scan ended but the replica still shows it running, a
// lastScannedAt means a completed scan is the best known result. A scan already queued or running finishes even after
// the job is paused, so it wins over Paused.
const knownScanStatus = (
  discovery: Pick<TPkiDiscovery, "lastScanStatus" | "lastScannedAt" | "scanInFlight">
) => {
  const replicaInFlight = isPkiDiscoveryScanInFlight(discovery.lastScanStatus);
  if (isOwnScanInFlight(discovery))
    return replicaInFlight ? discovery.lastScanStatus : PkiDiscoveryScanStatus.Pending;
  if (replicaInFlight && discovery.lastScannedAt) return PkiDiscoveryScanStatus.Completed;
  return discovery.lastScanStatus;
};

export const discoveryStatus = (
  discovery: Pick<
    TPkiDiscovery,
    "lastScanStatus" | "isActive" | "lastScanMessage" | "lastScannedAt" | "scanInFlight"
  >,
  showWarnings = true
): DiscoveryStatus => {
  const status = knownScanStatus(discovery);
  switch (status) {
    case PkiDiscoveryScanStatus.Running:
      return { tone: "info", label: "Running" };
    case PkiDiscoveryScanStatus.Pending:
      return { tone: "info", label: "Pending" };
    default:
      break;
  }
  if (!discovery.isActive) return { tone: "outline", label: "Paused" };
  switch (status) {
    case PkiDiscoveryScanStatus.Completed:
      return showWarnings && discovery.lastScanMessage
        ? { tone: "warn", label: "Warning", reason: discovery.lastScanMessage }
        : { tone: "ok", label: "Active" };
    case PkiDiscoveryScanStatus.Failed:
      return { tone: "bad", label: "Error" };
    default:
      return { tone: "outline", label: "Not run" };
  }
};

// Only these mean the job is gone or hidden from the viewer; anything else is a failed load worth retrying.
export const isDiscoveryMissing = (error: unknown) =>
  isAxiosError(error) && (error.response?.status === 404 || error.response?.status === 403);
