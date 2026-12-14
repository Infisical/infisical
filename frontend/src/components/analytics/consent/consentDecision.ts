export type TConsentDecision = { marketing: boolean; storeAnalytics: boolean };

/**
 * Turns the c15t consent state into what the app acts on, or undefined while there is nothing to act on yet.
 * In the EU (opt-in) c15t can report a category as granted before the visitor answers, so only a recorded answer
 * counts there. Elsewhere the banner does not ask and marketing is allowed. PostHog stores IDs only with a recorded
 * analytics answer: that answer is in the consent cookie PostHog reads on every page, so it stays cookieless
 * everywhere without one rather than switching storage between the login page and the app.
 */
export const getConsentDecision = ({
  hasFetchedBanner,
  model,
  hasRecordedAnswer,
  hasMarketingConsent,
  hasMeasurementConsent
}: {
  hasFetchedBanner: boolean;
  model: string | null;
  hasRecordedAnswer: boolean;
  hasMarketingConsent: boolean;
  hasMeasurementConsent: boolean;
}): TConsentDecision | undefined => {
  if (!hasFetchedBanner || (model === "opt-in" && !hasRecordedAnswer)) return undefined;
  return {
    marketing: hasMarketingConsent,
    storeAnalytics: hasRecordedAnswer && hasMeasurementConsent
  };
};
