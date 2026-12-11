import type { V4ExposureReason } from "@app/lib/analytics";

const SHOUT_DISMISSED_KEY = "v4-rollout-shout-dismissed";

const HASH_MODULUS = 1_000_000_007;

// A polynomial hash of the org id: a stable bucket from 0 to 99, so raising the percentage only adds orgs.
export const v4RolloutBucket = (orgId: string) => {
  let hash = 0;
  for (let i = 0; i < orgId.length; i += 1) {
    hash = (hash * 131 + orgId.charCodeAt(i)) % HASH_MODULUS;
  }
  return hash % 100;
};

// The prominent switch (top-bar button and first-load popup) shows when the org is in the
// percentage rollout or the PostHog flag is on for this user.
export const v4ExposureOf = (
  isInRollout: boolean,
  isFlagOn: boolean
): V4ExposureReason | undefined => {
  if (isInRollout && isFlagOn) return "rollout-and-flag";
  if (isInRollout) return "rollout";
  return isFlagOn ? "flag" : undefined;
};

export const isOrgInV4Rollout = (orgId: string, percentage: number | undefined) =>
  v4RolloutBucket(orgId) < (percentage ?? 0);

export const isV4ShoutDismissed = () => {
  try {
    return window.localStorage.getItem(SHOUT_DISMISSED_KEY) === "true";
  } catch {
    return true;
  }
};

export const dismissV4Shout = () => {
  try {
    window.localStorage.setItem(SHOUT_DISMISSED_KEY, "true");
  } catch {
    // The prompt hides for this page view either way.
  }
};
