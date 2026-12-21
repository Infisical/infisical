import type { TPkiDiscovery } from "@app/hooks/api/pkiDiscovery/types";

const MANUAL_SCAN_COOLDOWN_HOURS = 24;
const MINUTE_MS = 60 * 1000;

// Mirrors triggerScan on the server: lastScannedAt is set only by a completed scan, so a failed one can be retried at once.
export const manualScanAvailableAt = (
  { lastScannedAt }: Pick<TPkiDiscovery, "lastScannedAt">,
  now = Date.now()
) => {
  if (!lastScannedAt) return undefined;
  const availableAt =
    new Date(lastScannedAt).getTime() + MANUAL_SCAN_COOLDOWN_HOURS * 60 * MINUTE_MS;
  if (availableAt <= now) return undefined;
  return new Date(Math.ceil(availableAt / MINUTE_MS) * MINUTE_MS);
};

export const scanCooldownReason = (
  discovery: Pick<TPkiDiscovery, "lastScannedAt">,
  now = Date.now()
) => {
  const availableAt = manualScanAvailableAt(discovery, now);
  if (!availableAt) return undefined;
  const when = availableAt.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short"
  });
  return `This job completed a scan less than ${MANUAL_SCAN_COOLDOWN_HOURS} hours ago. You can run a manual scan again after ${when}.`;
};
