import { PkiDiscoveryScanStatus, TPkiDiscovery, TPkiDiscoveryScanState } from "./types";

export const SCAN_IN_FLIGHT_POLL_MS = 5000;
// Slow background poll while idle, so a scan started elsewhere (on a schedule, or in another tab) is still picked up.
export const SCAN_IDLE_POLL_MS = 30000;
// ACM scans can run for hours, and a scan whose worker died stays in flight until the server gives up on it.
const FAST_POLL_WINDOW_MS = 5 * 60 * 1000;

export const isPkiDiscoveryScanInFlight = (status?: PkiDiscoveryScanStatus | null) =>
  status === PkiDiscoveryScanStatus.Pending || status === PkiDiscoveryScanStatus.Running;

// scanInFlight is read from the primary, so it wins over a status that can come from a lagging replica.
export const isOwnScanInFlight = (
  discovery: Pick<TPkiDiscovery, "lastScanStatus" | "scanInFlight">
) => discovery.scanInFlight ?? isPkiDiscoveryScanInFlight(discovery.lastScanStatus);

const scanningSince = new WeakMap<object, number>();

/** Polls fast for the first minutes of a scan the poller sees, then backs off; `poller` keys that start time. */
export const getScanStateRefetchInterval = (
  state: TPkiDiscoveryScanState | undefined,
  poller: object,
  now = Date.now()
) => {
  if (!state?.inFlightDiscoveryIds.length) {
    scanningSince.delete(poller);
    return SCAN_IDLE_POLL_MS;
  }
  const since = scanningSince.get(poller) ?? now;
  scanningSince.set(poller, since);
  return now - since < FAST_POLL_WINDOW_MS ? SCAN_IN_FLIGHT_POLL_MS : SCAN_IDLE_POLL_MS;
};
