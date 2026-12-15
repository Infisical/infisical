import { useSyncExternalStore } from "react";

import { analytics } from "@app/lib/analytics";
import { watchServerFeatureFlags } from "@app/lib/analytics/experiments/watchServerFeatureFlags";

import {
  canPreviewV4States,
  readV4Flags,
  setV4InternalUser,
  V4_FLAGS_CACHE_KEY,
  type V4Flags
} from "./v4AppFlag";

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

// Called once at boot, before PostHog's first response, so that response and every later one (a
// sign-in as someone else) reaches the cache. A failed load keeps the cached values.
export const watchV4Flags = () => {
  if (watching) return;
  watching = true;
  const client = analytics.getFeatureFlagClient();
  // Without PostHog no flag can be on. Dev and preview deploys keep a hand-set cache to preview the states.
  if (!client) {
    if (!canPreviewV4States()) writeV4Flags(null);
    return;
  }
  watchServerFeatureFlags({
    client,
    featureFlags: [V4_FLAG_KEYS.prominentSwitch, V4_FLAG_KEYS.defaultCohort],
    onLoaded: (values) =>
      writeV4Flags({
        prominentSwitch: values[V4_FLAG_KEYS.prominentSwitch] === true,
        defaultCohort: values[V4_FLAG_KEYS.defaultCohort] === true
      })
  });
};

// The cache belongs to the person signed in, so signing out clears it.
export const clearV4Flags = () => {
  setV4InternalUser(undefined);
  writeV4Flags(null);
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
