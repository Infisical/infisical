import { analytics, type V4SwitchSource } from "@app/lib/analytics";

import { isInfisicalCloud } from "./platform";

const PREFERENCE_KEY = "v4-app";

const PREVIEW_HOST = /^pr-\d+\.preview\.infisical\.com$/;

export const isPreviewDeploy = () => PREVIEW_HOST.test(window.location.hostname);

export const canPreviewV4States = () => import.meta.env.DEV || isPreviewDeploy();

const readPreference = () => {
  try {
    const value = window.localStorage.getItem(PREFERENCE_KEY);
    return value === "on" || value === "off" ? value : undefined;
  } catch {
    return undefined;
  }
};

export const hasV4Preference = () => readPreference() !== undefined;

export type V4Flags = { prominentSwitch: boolean; defaultCohort: boolean };

// PostHog flags arrive after the app renders, so useV4Flags keeps the last evaluation here for
// synchronous reads (route guards) on the next load. A failed evaluation keeps the previous value.
export const V4_FLAGS_CACHE_KEY = "v4-flags";

const NO_FLAGS: V4Flags = { prominentSwitch: false, defaultCohort: false };

let lastFlagsRaw: string | null | undefined;
let lastFlags = NO_FLAGS;

export const readV4Flags = (): V4Flags => {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(V4_FLAGS_CACHE_KEY);
  } catch {
    return NO_FLAGS;
  }
  if (raw === lastFlagsRaw) return lastFlags;
  lastFlagsRaw = raw;
  try {
    const parsed = JSON.parse(raw ?? "null") as Partial<V4Flags> | null;
    lastFlags = {
      prominentSwitch: parsed?.prominentSwitch === true,
      defaultCohort: parsed?.defaultCohort === true
    };
  } catch {
    lastFlags = NO_FLAGS;
  }
  return lastFlags;
};

// The default-to-v4 cohort only applies to someone who never chose a UI in this browser.
export const isDefaultedToV4 = () =>
  readPreference() === undefined && !isPreviewDeploy() && readV4Flags().defaultCohort;

const INTERNAL_USER_KEY = "v4-internal-user";
const INTERNAL_EMAIL = /^[^@\s]+@infisical\.com$/i;

// Route guards read this synchronously, so the session guard records it each time it loads the user.
export const setV4InternalUser = (user?: {
  email?: string | null;
  isEmailVerified?: boolean | null;
}) => {
  const isInternal =
    (isInfisicalCloud() || canPreviewV4States()) &&
    user?.isEmailVerified === true &&
    INTERNAL_EMAIL.test(user.email ?? "");
  try {
    if (isInternal) window.localStorage.setItem(INTERNAL_USER_KEY, "true");
    else window.localStorage.removeItem(INTERNAL_USER_KEY);
  } catch {
    // Without storage nobody is enforced.
  }
};

// Infisical staff in the default-to-v4 cohort use v4 whatever they chose before. Turning the
// cohort flag off for them ends it, and everyone else keeps the choice they saved.
export const isV4Enforced = () => {
  if (!readV4Flags().defaultCohort) return false;
  try {
    return window.localStorage.getItem(INTERNAL_USER_KEY) === "true";
  } catch {
    return false;
  }
};

// v3 is the default: v4 renders for someone who turned it on in this browser, or who never chose
// and is in the default-to-v4 cohort. Preview deploys start in v4 so a pull request can be reviewed there.
export const isV4AppEnabled = () =>
  isV4Enforced() ||
  (readPreference() ?? (isPreviewDeploy() || readV4Flags().defaultCohort ? "on" : "off")) === "on";

export const setV4Preference = (
  enabled: boolean,
  { source, orgId }: { source: V4SwitchSource; orgId?: string }
) => {
  const previous = readPreference();
  const next = enabled ? "on" : "off";
  const defaulted = isDefaultedToV4();
  try {
    window.localStorage.setItem(PREFERENCE_KEY, next);
  } catch {
    return false;
  }
  if (orgId && previous !== next) analytics.captureV4Switched(enabled, source, orgId, defaulted);
  return true;
};
