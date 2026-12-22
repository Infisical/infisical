import { isOwnScanInFlight } from "@app/hooks/api/pkiDiscovery/polling";
import { PkiDiscoveryScanStatus, type TPkiDiscovery } from "@app/hooks/api/pkiDiscovery/types";

type DiscoveryStatus = {
  tone: "ok" | "warn" | "bad" | "info" | "outline";
  label: string;
  reason?: string;
};

export const discoveryStatus = (
  discovery: Pick<
    TPkiDiscovery,
    "lastScanStatus" | "isActive" | "lastScanMessage" | "scanInFlight"
  >,
  showWarnings = true
): DiscoveryStatus => {
  const status = discovery.lastScanStatus;
  // A scan already queued or running finishes even after the job is paused, so it wins over Paused.
  if (status === PkiDiscoveryScanStatus.Running) return { tone: "info", label: "Running" };
  if (isOwnScanInFlight(discovery)) return { tone: "info", label: "Pending" };
  if (!discovery.isActive) return { tone: "outline", label: "Paused" };
  switch (status) {
    case PkiDiscoveryScanStatus.Completed:
      return showWarnings && discovery.lastScanMessage
        ? { tone: "warn", label: "Warning", reason: discovery.lastScanMessage }
        : { tone: "ok", label: "Active" };
    case PkiDiscoveryScanStatus.Failed:
      return { tone: "bad", label: "Error", reason: discovery.lastScanMessage ?? undefined };
    default:
      return { tone: "outline", label: "Not run" };
  }
};
