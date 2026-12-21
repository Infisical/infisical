import { useRef } from "react";

import { PkiDiscoveryScanStatus, TPkiDiscovery } from "./types";

export const SCAN_IN_FLIGHT_POLL_MS = 5000;
// Slow background poll while idle so a scan started elsewhere (scheduled auto-scan, or a
// stale terminal status read from a replica right after triggering) is still picked up.
export const SCAN_IDLE_POLL_MS = 30000;
// A scan stuck Pending or Running (a worker that died) would otherwise keep every open page polling fast for good.
const FAST_POLL_WINDOW_MS = 5 * 60 * 1000;

type TScanState = Pick<TPkiDiscovery, "lastScanStatus" | "projectScanInFlight" | "scanInFlight">;

export const isPkiDiscoveryScanInFlight = (status?: PkiDiscoveryScanStatus | null) =>
  status === PkiDiscoveryScanStatus.Pending || status === PkiDiscoveryScanStatus.Running;

// scanInFlight wins over the status: a job whose scan was lost keeps its Pending or Running status, but the server stops
// counting it as in flight after 20 hours.
export const isOwnScanInFlight = (discovery: Pick<TScanState, "lastScanStatus" | "scanInFlight">) =>
  discovery.scanInFlight ?? isPkiDiscoveryScanInFlight(discovery.lastScanStatus);

const isProjectScanning = (discovery: TScanState) =>
  isOwnScanInFlight(discovery) || discovery.projectScanInFlight;

const scanningSince = new WeakMap<object, number>();

// Polls fast for the first minutes of a scan the poller sees, then backs off; `poller` keys that start time.
const scanPollInterval = <TIdle extends number | false>(
  poller: object,
  isScanning: boolean,
  idle: TIdle,
  now: number
) => {
  if (!isScanning) {
    scanningSince.delete(poller);
    return idle;
  }
  const since = scanningSince.get(poller) ?? now;
  scanningSince.set(poller, since);
  return now - since < FAST_POLL_WINDOW_MS ? SCAN_IN_FLIGHT_POLL_MS : SCAN_IDLE_POLL_MS;
};

export const getPkiDiscoveryRefetchInterval = (
  discovery: TScanState | undefined,
  poller: object,
  now = Date.now()
) =>
  scanPollInterval(
    poller,
    Boolean(discovery && isProjectScanning(discovery)),
    SCAN_IDLE_POLL_MS,
    now
  );

// The list only needs fresh rows while a scan can change them; once none runs, nothing on it moves by itself.
export const getPkiDiscoveryListRefetchInterval = (
  list: { discoveries: TScanState[] } | undefined,
  poller: object,
  now = Date.now()
) => scanPollInterval(poller, Boolean(list?.discoveries.some(isProjectScanning)), false, now);

/** Interval for tables that follow a job's scan (its runs, its installations), with the same back-off. */
export const useScanPollInterval = (isScanning: boolean) => {
  const poller = useRef({});
  return scanPollInterval(poller.current, isScanning, false, Date.now());
};
