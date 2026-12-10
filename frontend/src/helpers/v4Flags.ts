import { useSyncExternalStore } from "react";

import { analytics } from "@app/lib/analytics";
import { resolveFeatureFlagVariant } from "@app/lib/analytics/experiments/resolveFeatureFlagVariant";

import { canPreviewV4States, readV4Flags, V4_FLAGS_CACHE_KEY, type V4Flags } from "./v4AppFlag";

export const V4_FLAG_KEYS = {
  prominentSwitch: "v4-prominent-switch",
  defaultCohort: "v4-default-cohort"
} as const;

const CHANGED_EVENT = "v4-flags-changed";

const writeV4Flags = (flags: V4Flags | null) => {
  try {
    if (flags) window.localStorage.setItem(V4_FLAGS_CACHE_KEY, JSON.stringify(flags));
    else window.localStorage.removeItem(V4_FLAGS_CACHE_KEY);
  } catch {
    return;
  }
  window.dispatchEvent(new Event(CHANGED_EVENT));
};

let watching = false;

const watchV4Flags = () => {
  if (watching) return;
  watching = true;
  const client = analytics.getFeatureFlagClient();
  // Without PostHog no flag can be on. Dev and preview deploys keep a hand-set cache to preview the states.
  if (!client) {
    if (!canPreviewV4States()) writeV4Flags(null);
    return;
  }
  // A timeout or load error leaves the cached values in place rather than moving people between UIs.
  const resolved: Partial<V4Flags> = {};
  (Object.keys(V4_FLAG_KEYS) as (keyof V4Flags)[]).forEach((name) =>
    resolveFeatureFlagVariant<boolean | undefined>({
      client,
      fallback: undefined,
      featureFlag: V4_FLAG_KEYS[name],
      resolve: (value) => value === true,
      sendExposureEvent: false,
      timeoutMs: 5000,
      onResolved: (value) => {
        if (value === undefined) return;
        resolved[name] = value;
        if (resolved.prominentSwitch !== undefined && resolved.defaultCohort !== undefined)
          writeV4Flags({
            prominentSwitch: resolved.prominentSwitch,
            defaultCohort: resolved.defaultCohort
          });
      }
    })
  );
};

const subscribe = (onChange: () => void) => {
  watchV4Flags();
  window.addEventListener(CHANGED_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(CHANGED_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
};

export const useV4Flags = () => useSyncExternalStore(subscribe, readV4Flags);
