import { useEffect, useReducer } from "react";

import { isOwnScanInFlight } from "@app/hooks/api/pkiDiscovery/polling";
import type { TPkiDiscovery } from "@app/hooks/api/pkiDiscovery/types";

const MANUAL_SCAN_COOLDOWN_HOURS = 24;
const MINUTE_MS = 60 * 1000;
// The server times the cooldown by its own clock, so Run scan waits this long past the end in case the browser's runs
// ahead. A click the server still refuses refetches the job, which shows its reason again.
const CLOCK_SKEW_GRACE_MS = 5000;

export const SCAN_PAUSED_REASON = "This job is paused";
export const SCAN_RUNNING_REASON = "A scan is already running";
export const SCAN_STARTING_REASON = "A scan is starting";
export const PROJECT_SCAN_RUNNING_REASON =
  "Another scan is already running in this project. Only one concurrent scan per project is allowed.";

export type RunScanSubject = Pick<
  TPkiDiscovery,
  "isActive" | "lastScanStatus" | "lastScannedAt" | "projectScanInFlight" | "scanInFlight"
>;

// Mirrors triggerScan on the server: lastScannedAt is set only by a completed scan, so a failed one can be retried at once.
const cooldownEndsAt = ({ lastScannedAt }: Pick<TPkiDiscovery, "lastScannedAt">, now: number) => {
  if (!lastScannedAt) return undefined;
  const endsAt = new Date(lastScannedAt).getTime() + MANUAL_SCAN_COOLDOWN_HOURS * 60 * MINUTE_MS;
  return endsAt > now ? endsAt : undefined;
};

// Rounded up to the minute, as the server's refusal is, so the time shown is never before the server allows a scan.
export const manualScanAvailableAt = (
  discovery: Pick<TPkiDiscovery, "lastScannedAt">,
  now = Date.now()
) => {
  const endsAt = cooldownEndsAt(discovery, now);
  return endsAt === undefined ? undefined : new Date(Math.ceil(endsAt / MINUTE_MS) * MINUTE_MS);
};

export const scanCooldownReason = (
  discovery: Pick<TPkiDiscovery, "lastScannedAt">,
  now = Date.now()
) => {
  const availableAt = manualScanAvailableAt(discovery, now - CLOCK_SKEW_GRACE_MS);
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

type RunScanContext = {
  /** The role's reason, when the viewer can't run a scan. */
  permissionReason?: string;
  /** A Run scan request is in flight; the project allows one scan, so every job waits for it. */
  isStarting: boolean;
};

// Checks in triggerScan's order on the server, so the button gives the reason a click would get.
export const runScanBlockedReason = (
  discovery: RunScanSubject,
  { permissionReason, isStarting }: RunScanContext,
  now = Date.now()
) => {
  if (permissionReason) return permissionReason;
  if (isStarting) return SCAN_STARTING_REASON;
  if (!discovery.isActive) return SCAN_PAUSED_REASON;
  const cooldown = scanCooldownReason(discovery, now);
  if (cooldown) return cooldown;
  if (isOwnScanInFlight(discovery)) return SCAN_RUNNING_REASON;
  if (discovery.projectScanInFlight) return PROJECT_SCAN_RUNNING_REASON;
  return undefined;
};

// A cooldown can run out while the page shows unchanged data, so the hook re-renders at the earliest exact expiry and
// when the tab becomes visible, since browser timers don't advance while the machine sleeps.
export const useRunScanBlockedReason = (discoveries: RunScanSubject[], context: RunScanContext) => {
  const [tick, rerender] = useReducer((count: number) => count + 1, 0);
  const now = Date.now();
  let nextEndsAt: number | undefined;
  discoveries.forEach((discovery) => {
    const endsAt = cooldownEndsAt(discovery, now - CLOCK_SKEW_GRACE_MS);
    if (endsAt !== undefined && (nextEndsAt === undefined || endsAt < nextEndsAt))
      nextEndsAt = endsAt;
  });

  useEffect(() => {
    if (nextEndsAt === undefined) return undefined;
    const timer = window.setTimeout(rerender, nextEndsAt + CLOCK_SKEW_GRACE_MS - Date.now());
    const onVisible = () => {
      if (document.visibilityState === "visible") rerender();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [nextEndsAt, tick]);

  return (discovery: RunScanSubject) => runScanBlockedReason(discovery, context);
};
