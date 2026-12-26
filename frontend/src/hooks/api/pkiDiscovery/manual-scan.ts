import { TPkiDiscovery } from "./types";

/**
 * Turns the wait the server sent into a time on this browser's clock, counted from when the response arrived, so a clock
 * that is wrong never changes how long Run scan stays off.
 */
export const withManualScanTime = <T extends Pick<TPkiDiscovery, "manualScanAvailableInSeconds">>(
  discovery: T,
  now = Date.now()
): T & { manualScanAvailableAt: number | null } => ({
  ...discovery,
  // Pods of the previous release don't send the wait; the server still refuses a scan that is too early.
  manualScanAvailableAt: discovery.manualScanAvailableInSeconds
    ? now + discovery.manualScanAvailableInSeconds * 1000
    : null
});
