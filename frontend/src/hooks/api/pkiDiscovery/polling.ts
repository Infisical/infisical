import { PkiDiscoveryScanStatus, TPkiDiscovery } from "./types";

export const SCAN_IN_FLIGHT_POLL_MS = 5000;
// Slow background poll while idle so a scan started elsewhere (scheduled auto-scan, or a
// stale terminal status read from a replica right after triggering) is still picked up.
export const SCAN_IDLE_POLL_MS = 30000;

type TScanState = Pick<TPkiDiscovery, "lastScanStatus" | "projectScanInFlight">;

export const isPkiDiscoveryScanInFlight = (status?: PkiDiscoveryScanStatus | null) =>
  status === PkiDiscoveryScanStatus.Pending || status === PkiDiscoveryScanStatus.Running;

const isProjectScanning = (discovery: TScanState) =>
  isPkiDiscoveryScanInFlight(discovery.lastScanStatus) || discovery.projectScanInFlight;

export const getPkiDiscoveryRefetchInterval = (discovery?: TScanState) =>
  discovery && isProjectScanning(discovery) ? SCAN_IN_FLIGHT_POLL_MS : SCAN_IDLE_POLL_MS;

// The list only needs fresh rows while a scan can change them; once none runs, nothing on it moves by itself.
export const getPkiDiscoveryListRefetchInterval = (list?: { discoveries: TScanState[] }) =>
  list?.discoveries.some(isProjectScanning) ? SCAN_IN_FLIGHT_POLL_MS : false;
