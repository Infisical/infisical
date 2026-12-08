import { isPostHogEnabled } from "@app/components/analytics/posthog";
import Telemetry from "@app/components/utilities/telemetry/Telemetry";

import {
  AnalyticsEvent,
  OrganizationAnalyticsEvent,
  OrganizationAnalyticsEventMap,
  SignupFlowCompletedProperties,
  ThemePreferenceChangedProperties,
  UiVersion
} from "./events";
import { type FeedbackSubmission, feedbackSurveyProperties } from "./feedback";

export const analytics = {
  isFeedbackAvailable: isPostHogEnabled,
  captureFeedback(orgId: string, submission: FeedbackSubmission) {
    this.captureForOrganization(
      AnalyticsEvent.FeedbackSurveySent,
      orgId,
      feedbackSurveyProperties(submission)
    );
  },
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
export { FEEDBACK_MAX_LENGTH, feedbackPage } from "./feedback";
export type { FeedbackSentiment } from "./feedback";
export type {
  BillingCancellationAction,
  FolderAccessChangeSource,
  FolderAccessSheetSource,
  FolderAccessAddSheetSource,
  OnboardingResource,
  SecretsAddResourceAction,
  SecretsAddResourceMenuLevel,
  SecretsAddResourceMenuSource
} from "./events";
