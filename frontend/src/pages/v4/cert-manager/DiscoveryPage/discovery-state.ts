import { isOwnScanInFlight, isPkiDiscoveryScanInFlight } from "@app/hooks/api/pkiDiscovery/polling";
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
  // scanInFlight also decides Run scan, so the badge and the button agree. A scan already queued or running finishes
  // even after the job is paused, so it wins over Paused.
  if (isOwnScanInFlight(discovery)) {
    return status === PkiDiscoveryScanStatus.Running
      ? { tone: "info", label: "Running" }
      : { tone: "info", label: "Pending" };
  }
  if (!discovery.isActive) return { tone: "outline", label: "Paused" };
  // The server stops counting a scan as in flight once it is too old to still be going.
  if (isPkiDiscoveryScanInFlight(status)) {
    return { tone: "bad", label: "Error", reason: "The last scan stopped before it finished" };
  }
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
