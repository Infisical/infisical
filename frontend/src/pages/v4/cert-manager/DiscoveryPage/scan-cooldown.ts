import { useEffect, useReducer } from "react";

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

// A cooldown can run out while the page shows unchanged data, so the hook re-renders at the earliest expiry and
// when the tab becomes visible, since browser timers don't advance while the machine sleeps.
export const useScanCooldownReason = (discoveries: Pick<TPkiDiscovery, "lastScannedAt">[]) => {
  const [tick, rerender] = useReducer((count: number) => count + 1, 0);
  const now = Date.now();
  let nextAvailableAt: number | undefined;
  discoveries.forEach((discovery) => {
    const availableAt = manualScanAvailableAt(discovery, now)?.getTime();
    if (
      availableAt !== undefined &&
      (nextAvailableAt === undefined || availableAt < nextAvailableAt)
    )
      nextAvailableAt = availableAt;
  });

  useEffect(() => {
    if (nextAvailableAt === undefined) return undefined;
    const timer = window.setTimeout(rerender, nextAvailableAt - Date.now());
    const onVisible = () => {
      if (document.visibilityState === "visible") rerender();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [nextAvailableAt, tick]);

  return (discovery: Pick<TPkiDiscovery, "lastScannedAt">) => scanCooldownReason(discovery);
};
