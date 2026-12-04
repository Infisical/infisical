import { getPostHog } from "@app/components/analytics/posthog";
import { resolveFeatureFlagVariant } from "@app/lib/analytics/experiments/resolveFeatureFlagVariant";

export const V4_APP_FLAG = "v4-app";

const PREFERENCE_KEY = "v4-app";

const PREVIEW_HOST = /^pr-\d+\.preview\.infisical\.com$/;

export const isPreviewDeploy = () => PREVIEW_HOST.test(window.location.hostname);

export const canPreviewV4States = () => import.meta.env.DEV || isPreviewDeploy();

type V4Preference = "on" | "off";

const readPreference = (): V4Preference | undefined => {
  try {
    const value = window.localStorage.getItem(PREFERENCE_KEY);
    return value === "on" || value === "off" ? value : undefined;
  } catch {
    return undefined;
  }
};

export const setV4Preference = (enabled: boolean) => {
  try {
    window.localStorage.setItem(PREFERENCE_KEY, enabled ? "on" : "off");
    return true;
  } catch {
    return false;
  }
};

const switchAnswers = new Map<string, Promise<boolean>>();

// The one gate for who can reach v4 at all. Flip the PostHog flag to show the switch to more people.
const resolveSwitchAvailable = () =>
  new Promise<boolean>((resolve) => {
    if (canPreviewV4States()) {
      resolve(true);
      return;
    }
    resolveFeatureFlagVariant({
      client: getPostHog(),
      fallback: false,
      featureFlag: V4_APP_FLAG,
      onResolved: resolve,
      resolve: (value) => value === true,
      sendExposureEvent: false,
      timeoutMs: 3000
    });
  });

// Cached per PostHog identity, so signing in re-asks for the identified user.
export const isV4SwitchAvailable = () => {
  const identity = getPostHog()?.get_distinct_id() ?? "";
  let answer = switchAnswers.get(identity);
  if (!answer) {
    answer = resolveSwitchAvailable();
    switchAnswers.set(identity, answer);
  }
  return answer;
};

// v3 is the default: v4 renders only for someone who can see the switch and turned it on.
// Preview deploys start in v4 so a pull request can be reviewed there.
export const isV4AppEnabled = async () => {
  const preference = readPreference() ?? (isPreviewDeploy() ? "on" : "off");
  if (preference === "off") return false;
  return isV4SwitchAvailable();
};
