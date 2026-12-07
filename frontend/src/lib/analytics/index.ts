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
  captureV4Switched(enabled: boolean, source: V4SwitchSource, orgId?: string) {
    const event = enabled ? AnalyticsEvent.V4SwitchedOn : AnalyticsEvent.V4SwitchedOff;
    if (orgId) {
      analytics.captureForOrganization(event, orgId, { source });
      return;
    }
    new Telemetry().getInstance().capture(event, { source });
  },
  captureV4DailySession(orgId: string) {
    const userId = new Telemetry().getInstance().api?.get_distinct_id();
    if (!userId) return;
    const key = `v4-session-day:${userId}`;
    const today = new Date().toISOString().slice(0, 10);
    try {
      if (window.localStorage.getItem(key) === today) return;
      window.localStorage.setItem(key, today);
    } catch {
      return;
    }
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
