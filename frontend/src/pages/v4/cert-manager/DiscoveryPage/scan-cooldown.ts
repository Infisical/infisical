import { useEffect, useReducer } from "react";

import { isOwnScanInFlight } from "@app/hooks/api/pkiDiscovery/polling";
import type { TPkiDiscovery } from "@app/hooks/api/pkiDiscovery/types";

export const SCAN_PAUSED_REASON = "This job is paused";
export const SCAN_RUNNING_REASON = "A scan is already running";
export const SCAN_STARTING_REASON = "A scan is starting";
export const OTHER_SCAN_RUNNING_REASON =
  "Another discovery job is running or waiting to start a scan. Wait for it to finish, then try again.";

export type RunScanSubject = Pick<
  TPkiDiscovery,
  "isActive" | "lastScanStatus" | "manualScanAvailableAt" | "otherScanInFlight" | "scanInFlight"
>;

const MINUTE_MS = 60 * 1000;

const cooldownEndsAt = (
  { manualScanAvailableAt }: Pick<TPkiDiscovery, "manualScanAvailableAt">,
  now: number
) => (manualScanAvailableAt && manualScanAvailableAt > now ? manualScanAvailableAt : undefined);

export const scanCooldownReason = (
  discovery: Pick<TPkiDiscovery, "manualScanAvailableAt">,
  now = Date.now()
) => {
  const endsAt = cooldownEndsAt(discovery, now);
  if (endsAt === undefined) return undefined;
  // Rounded up to the minute, as the server's refusal is, so the time shown is never before a scan is allowed.
  const when = new Date(Math.ceil(endsAt / MINUTE_MS) * MINUTE_MS).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short"
  });
  return `This job completed a scan less than 24 hours ago. You can run a manual scan again after ${when}.`;
};

type RunScanContext = {
  /** The role's reason, when the viewer can't run a scan. */
  permissionReason?: string;
  /** A Run scan request is in flight; only one runs at a time, so every job waits for it. */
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
  if (discovery.otherScanInFlight) return OTHER_SCAN_RUNNING_REASON;
  return undefined;
};

// A cooldown can run out while the page shows unchanged data, so the hook re-renders at the earliest exact expiry and
// when the tab becomes visible, since browser timers don't advance while the machine sleeps.
export const useRunScanBlockedReason = (discoveries: RunScanSubject[], context: RunScanContext) => {
  const [tick, rerender] = useReducer((count: number) => count + 1, 0);
  const now = Date.now();
  let nextEndsAt: number | undefined;
  discoveries.forEach((discovery) => {
    const endsAt = cooldownEndsAt(discovery, now);
    if (endsAt !== undefined && (nextEndsAt === undefined || endsAt < nextEndsAt))
      nextEndsAt = endsAt;
  });

  useEffect(() => {
    if (nextEndsAt === undefined) return undefined;
    const timer = window.setTimeout(rerender, nextEndsAt - Date.now());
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
