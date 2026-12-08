import { analytics, type V4SwitchSource } from "@app/lib/analytics";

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

// v3 is the default: v4 renders only for someone who turned it on in this browser.
// Preview deploys start in v4 so a pull request can be reviewed there.
export const isV4AppEnabled = () =>
  (readPreference() ?? (isPreviewDeploy() ? "on" : "off")) === "on";

export const setV4Preference = (
  enabled: boolean,
  { source, orgId }: { source: V4SwitchSource; orgId?: string }
) => {
  const wasEnabled = isV4AppEnabled();
  try {
    window.localStorage.setItem(PREFERENCE_KEY, enabled ? "on" : "off");
  } catch {
    return false;
  }
  if (orgId && wasEnabled !== enabled) analytics.captureV4Switched(enabled, source, orgId);
  return true;
};
