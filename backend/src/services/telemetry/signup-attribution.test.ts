import {
  buildHubSpotSignupSurveyFields,
  isWithinSignupSurveyWindow,
  buildHubSpotFirstTouchFields,
  parseFirstTouchCookie,
  resolveSignupPageUri,
  sanitizeAttributionUrl,
  SignupFirstTouchSchema
} from "./signup-attribution";

describe("sanitizeAttributionUrl", () => {
  test("keeps only attribution params and drops secrets, credentials and the fragment", () => {
    expect(
      sanitizeAttributionUrl(
        "https://user:pass@app.infisical.com/signupinvite?token=secret&utm_source=google&gclid=abc&code=123#frag",
        { keepAttributionParams: true }
      )
    ).toBe("https://app.infisical.com/signupinvite?utm_source=google&gclid=abc");
  });

  test("drops every query param when attribution params are not kept", () => {
    expect(
      sanitizeAttributionUrl("https://www.google.com/search?q=infisical&utm_source=x", { keepAttributionParams: false })
    ).toBe("https://www.google.com/search");
  });

  test("rejects non-http URLs and garbage", () => {
    expect(sanitizeAttributionUrl("ftp://files.example.com/x", { keepAttributionParams: true })).toBeUndefined();
    expect(sanitizeAttributionUrl("not a url", { keepAttributionParams: true })).toBeUndefined();
    expect(
      sanitizeAttributionUrl(`https://a.com/${"a".repeat(3000)}`, { keepAttributionParams: true })
    ).toBeUndefined();
  });
});

describe("parseFirstTouchCookie", () => {
  const value = { utmSource: "test", landingPage: "https://infisical.com/?utm_source=test", unknownKey: "x" };

  test("parses raw and URL-encoded JSON and strips unknown keys", () => {
    expect(parseFirstTouchCookie(JSON.stringify(value))).toEqual({
      utmSource: "test",
      landingPage: "https://infisical.com/?utm_source=test"
    });
    expect(parseFirstTouchCookie(encodeURIComponent(JSON.stringify(value)))?.utmSource).toBe("test");
  });

  test("drops malformed, oversized or invalid cookies", () => {
    expect(parseFirstTouchCookie(undefined)).toBeUndefined();
    expect(parseFirstTouchCookie("{not json")).toBeUndefined();
    expect(parseFirstTouchCookie(JSON.stringify({ utmSource: "a".repeat(300) }))).toBeUndefined();
    expect(parseFirstTouchCookie(JSON.stringify({ landingPage: "ftp://files.example.com/x" }))).toBeUndefined();
    expect(parseFirstTouchCookie("a".repeat(5000))).toBeUndefined();
  });

  test("strips control characters from values", () => {
    expect(SignupFirstTouchSchema.parse({ utmSource: "a\nb\u0000c" }).utmSource).toBe("abc");
  });
});

describe("resolveSignupPageUri", () => {
  test("accepts a page on the instance host and sanitizes it", () => {
    expect(
      resolveSignupPageUri("https://app.infisical.com/signup?token=x&utm_medium=cpc", "https://app.infisical.com")
    ).toBe("https://app.infisical.com/signup?utm_medium=cpc");
  });

  test("rejects a page on another host", () => {
    expect(resolveSignupPageUri("https://evil.example.com/signup", "https://app.infisical.com")).toBeUndefined();
  });
});

describe("buildHubSpotFirstTouchFields", () => {
  test("maps values to HubSpot properties, skips empty ones and never sends li_fat_id", () => {
    expect(
      buildHubSpotFirstTouchFields({
        utmSource: "google",
        utmMedium: "",
        liFatId: "li",
        referrer: "https://www.google.com/search?q=secret",
        landingPage: "https://infisical.com/pricing?utm_campaign=c&email=a@b.com"
      })
    ).toEqual([
      { name: "utm_source", value: "google" },
      { name: "first_touch_referrer", value: "https://www.google.com/search" },
      { name: "first_touch_landing_page", value: "https://infisical.com/pricing?utm_campaign=c" }
    ]);
  });

  test("returns nothing without first-touch data", () => {
    expect(buildHubSpotFirstTouchFields(undefined)).toEqual([]);
  });
});

describe("isWithinSignupSurveyWindow", () => {
  const now = new Date("2026-12-04T12:00:00Z");

  test("accepts an account created within the last 24 hours", () => {
    expect(isWithinSignupSurveyWindow(new Date("2026-12-04T11:00:00Z"), now)).toBe(true);
    expect(isWithinSignupSurveyWindow(new Date("2026-12-03T12:00:00Z"), now)).toBe(true);
  });

  test("rejects older accounts and creation times in the future", () => {
    expect(isWithinSignupSurveyWindow(new Date("2026-12-03T11:59:59Z"), now)).toBe(false);
    expect(isWithinSignupSurveyWindow(new Date("2026-12-04T12:00:01Z"), now)).toBe(false);
  });
});

describe("buildHubSpotSignupSurveyFields", () => {
  test("sends the email, the cleaned answer and the attribution type", () => {
    expect(
      buildHubSpotSignupSurveyFields({
        email: "a@b.com",
        attributionSource: "  Claude\n told me ",
        attributionType: "user_provided"
      })
    ).toEqual([
      { name: "email", value: "a@b.com" },
      { name: "how_did_you_hear_about_us", value: "Claude told me" },
      { name: "attribution_type", value: "user_provided" }
    ]);
  });

  test("sends nothing for an empty answer", () => {
    expect(
      buildHubSpotSignupSurveyFields({ email: "a@b.com", attributionSource: " \n ", attributionType: "user_provided" })
    ).toBeUndefined();
  });
});
