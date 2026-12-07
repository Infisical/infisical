import Telemetry from "@app/components/utilities/telemetry/Telemetry";

import {
  AnalyticsEvent,
  OrganizationAnalyticsEvent,
  OrganizationAnalyticsEventMap,
  SignupFlowCompletedProperties,
  ThemePreferenceChangedProperties,
  UiVersion,
  V4SwitchSource
} from "./events";

const V4_SESSION_DAY_KEY = "v4-session-day";

export const analytics = {
  captureThemePreferenceChanged(properties: ThemePreferenceChangedProperties) {
    const telemetry = new Telemetry().getInstance();
    telemetry.capture(AnalyticsEvent.ThemePreferenceChanged, properties);
  },
  captureSignupFlowCompleted(properties: SignupFlowCompletedProperties) {
    const telemetry = new Telemetry().getInstance();
    telemetry.capture(AnalyticsEvent.SignupFlowCompleted, properties);
  },
  captureOnboardingDocumentationClicked() {
    const telemetry = new Telemetry().getInstance();
    telemetry.capture(AnalyticsEvent.OnboardingDocumentationClicked);
  },
  registerUiVersion(uiVersion: UiVersion) {
    try {
      new Telemetry().getInstance().api?.register({ ui_version: uiVersion });
    } catch (error) {
      console.error("PostHog", error);
    }
  },
  unregisterUiVersion() {
    try {
      new Telemetry().getInstance().api?.unregister("ui_version");
    } catch (error) {
      console.error("PostHog", error);
    }
  },
  captureV4Switched(enabled: boolean, source: V4SwitchSource, orgId: string) {
    analytics.captureForOrganization(
      enabled ? AnalyticsEvent.V4SwitchedOn : AnalyticsEvent.V4SwitchedOff,
      orgId,
      { source }
    );
  },
  captureV4DailySession({ userId, orgId }: { userId: string; orgId: string }) {
    if (!new Telemetry().getInstance().api) return;
    const today = new Date().toISOString().slice(0, 10);
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(V4_SESSION_DAY_KEY) ?? "{}");
      const seen = Object.fromEntries(
        Object.entries(stored && typeof stored === "object" ? stored : {}).filter(
          ([, day]) => day === today
        )
      );
      if (seen[userId]) return;
      window.localStorage.setItem(V4_SESSION_DAY_KEY, JSON.stringify({ ...seen, [userId]: today }));
    } catch {
      return;
    }
    analytics.registerUiVersion("v4");
    analytics.captureForOrganization(AnalyticsEvent.V4DailySession, orgId, {});
  },
  captureForOrganization<Event extends OrganizationAnalyticsEvent>(
    event: Event,
    orgId: string,
    properties: OrganizationAnalyticsEventMap[Event]
  ) {
    const telemetry = new Telemetry().getInstance();
    telemetry.capture(event, {
      ...properties,
      orgId,
      $groups: { organization: orgId }
    });
  }
};

export { AnalyticsEvent };
export type {
  BillingCancellationAction,
  FolderAccessChangeSource,
  FolderAccessSheetSource,
  FolderAccessAddSheetSource,
  OnboardingResource,
  SecretsAddResourceAction,
  SecretsAddResourceMenuLevel,
  SecretsAddResourceMenuSource,
  V4SwitchSource
} from "./events";
