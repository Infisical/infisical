import type { PostHog } from "posthog-js";

type FeatureFlagClient = Pick<PostHog, "getFeatureFlag" | "onFeatureFlags">;

// For flags that follow the signed-in user for the life of the tab, unlike a one-time
// resolveFeatureFlagVariant assignment. It reads only after a successful server response: before
// one, posthog-js answers from values persisted for whoever last used this browser, and an inactive
// flag and a flag that has not loaded yet both read as undefined.
export const watchServerFeatureFlags = <K extends string>({
  client,
  featureFlags,
  onLoaded
}: {
  client: FeatureFlagClient;
  featureFlags: readonly K[];
  onLoaded: (values: Record<K, unknown>) => void;
}) =>
  client.onFeatureFlags((_flags, _variants, context) => {
    if (context?.errorsLoading !== false) return;
    try {
      onLoaded(
        Object.fromEntries(
          featureFlags.map((key) => [
            key,
            client.getFeatureFlag(key, { send_event: false, fresh: true })
          ])
        ) as Record<K, unknown>
      );
    } catch {
      // The previous values stand until the next response.
    }
  });
