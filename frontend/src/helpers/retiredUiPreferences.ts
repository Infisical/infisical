// Keys the Classic and new UI switch left in this browser. Nothing reads them since Classic was
// removed, so a saved choice of Classic can't send anyone anywhere.
const RETIRED_KEYS = [
  "v4-app",
  "v4-flags",
  "v4-rollout-shout-dismissed",
  "v4-welcome-dismissed"
] as const;

export const clearRetiredUiPreferences = () => {
  try {
    RETIRED_KEYS.forEach((key) => window.localStorage.removeItem(key));
    window.sessionStorage.removeItem("v4-welcome-viewed");
  } catch {
    // Storage can be blocked; the keys are inert either way.
  }
};
