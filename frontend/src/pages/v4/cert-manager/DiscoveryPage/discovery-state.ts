import { isAxiosError } from "axios";

import { PkiDiscoveryScanStatus, type TPkiDiscovery } from "@app/hooks/api/pkiDiscovery/types";

type DiscoveryStatus = {
  tone: "ok" | "warn" | "bad" | "info" | "outline";
  label: string;
  reason?: string;
};

// A scan already queued or running finishes even after the job is paused, so it wins over Paused.
export const discoveryStatus = (
  discovery: Pick<TPkiDiscovery, "lastScanStatus" | "isActive" | "lastScanMessage">,
  showWarnings = true
): DiscoveryStatus => {
  switch (discovery.lastScanStatus) {
    case PkiDiscoveryScanStatus.Running:
      return { tone: "info", label: "Running" };
    case PkiDiscoveryScanStatus.Pending:
      return { tone: "info", label: "Pending" };
    default:
      break;
  }
  if (!discovery.isActive) return { tone: "outline", label: "Paused" };
  switch (discovery.lastScanStatus) {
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
