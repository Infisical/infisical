import { describe, expect, test } from "vitest";

import { getConsentDecision } from "./consentDecision";

const base = {
  hasFetchedBanner: true,
  model: "opt-in",
  hasRecordedAnswer: false,
  hasMarketingConsent: true,
  hasMeasurementConsent: true
};

describe("getConsentDecision", () => {
  test("waits until c15t knows the visitor's jurisdiction", () => {
    expect(getConsentDecision({ ...base, hasFetchedBanner: false, model: null })).toBeUndefined();
  });

  test("ignores categories c15t reports as granted before an EU visitor answers", () => {
    expect(getConsentDecision(base)).toBeUndefined();
  });

  test("follows an EU visitor's recorded answer", () => {
    expect(getConsentDecision({ ...base, hasRecordedAnswer: true })).toEqual({
      marketing: true,
      storeAnalytics: true
    });
    expect(
      getConsentDecision({
        ...base,
        hasRecordedAnswer: true,
        hasMarketingConsent: false,
        hasMeasurementConsent: false
      })
    ).toEqual({ marketing: false, storeAnalytics: false });
  });

  test("allows marketing where the banner does not ask, but keeps PostHog cookieless", () => {
    expect(getConsentDecision({ ...base, model: null })).toEqual({
      marketing: true,
      storeAnalytics: false
    });
  });
});
