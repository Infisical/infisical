import { z } from "zod";

import { SIGNUP } from "@app/lib/api-docs";

// Shared with the marketing site, which writes the same cookie on `.infisical.com`.
export const FIRST_TOUCH_COOKIE_NAME = "infisical_first_touch";

const MAX_ATTRIBUTION_VALUE_LENGTH = 256;
const MAX_ATTRIBUTION_URL_LENGTH = 2048;
const MAX_FIRST_TOUCH_COOKIE_LENGTH = 4096;

// Only these query parameters survive on a landing page or signup page URL. App URLs carry invite tokens,
// email verification codes and other secrets in their query strings, and none of that may reach HubSpot.
const ATTRIBUTION_QUERY_PARAMS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "gclid",
  "msclkid",
  "li_fat_id"
] as const;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/g;

const isHttpUrl = (value: string) => {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};

const attributionValueSchema = z
  .string()
  .trim()
  .max(MAX_ATTRIBUTION_VALUE_LENGTH)
  .transform((value) => value.replace(CONTROL_CHARACTERS, ""))
  .optional();

export const AttributionUrlSchema = z
  .string()
  .trim()
  .max(MAX_ATTRIBUTION_URL_LENGTH)
  .refine(isHttpUrl, { message: "Must be an http or https URL" });

export const SignupFirstTouchSchema = z.object({
  utmSource: attributionValueSchema.describe(SIGNUP.FIRST_TOUCH.utmSource),
  utmMedium: attributionValueSchema.describe(SIGNUP.FIRST_TOUCH.utmMedium),
  utmCampaign: attributionValueSchema.describe(SIGNUP.FIRST_TOUCH.utmCampaign),
  utmContent: attributionValueSchema.describe(SIGNUP.FIRST_TOUCH.utmContent),
  utmTerm: attributionValueSchema.describe(SIGNUP.FIRST_TOUCH.utmTerm),
  gclid: attributionValueSchema.describe(SIGNUP.FIRST_TOUCH.gclid),
  msclkid: attributionValueSchema.describe(SIGNUP.FIRST_TOUCH.msclkid),
  liFatId: attributionValueSchema.describe(SIGNUP.FIRST_TOUCH.liFatId),
  referrer: AttributionUrlSchema.optional().describe(SIGNUP.FIRST_TOUCH.referrer),
  landingPage: AttributionUrlSchema.optional().describe(SIGNUP.FIRST_TOUCH.landingPage)
});

export type TSignupFirstTouch = z.infer<typeof SignupFirstTouchSchema>;

// App URLs can carry a bearer ID in the path (a shared secret link opens with no account), so on an app host only
// these public entry pages keep their path; every other app page is reduced to its origin. Marketing pages on
// infisical.com and external referrers keep their path.
const APP_ATTRIBUTION_PATHS = new Set(["/", "/login", "/signup", "/signup/sso", "/signupinvite", "/shared/new"]);

const isAppHost = (hostname: string) => hostname.endsWith(".infisical.com") && hostname !== "www.infisical.com";

const getAttributionPath = ({ hostname, pathname }: URL) => {
  if (!isAppHost(hostname)) return pathname;
  const appPath = pathname.replace(/^\/v4(?=\/|$)/, "").replace(/\/+$/, "") || "/";
  return APP_ATTRIBUTION_PATHS.has(appPath) ? pathname : "/";
};

/**
 * Reduces a URL to what attribution needs: origin, path and the allowlisted attribution query parameters.
 * Credentials, the fragment and every other query parameter are dropped. Returns undefined for anything that
 * is not an http(s) URL.
 */
export const sanitizeAttributionUrl = (
  value: string | undefined,
  { keepAttributionParams }: { keepAttributionParams: boolean }
): string | undefined => {
  if (!value || value.length > MAX_ATTRIBUTION_URL_LENGTH) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;

  const sanitized = new URL(`${parsed.origin}${getAttributionPath(parsed)}`);
  if (keepAttributionParams) {
    for (const param of ATTRIBUTION_QUERY_PARAMS) {
      const paramValue = parsed.searchParams.get(param);
      if (paramValue) sanitized.searchParams.set(param, paramValue.slice(0, MAX_ATTRIBUTION_VALUE_LENGTH));
    }
  }

  const result = sanitized.toString();
  return result.length > MAX_ATTRIBUTION_URL_LENGTH ? undefined : result;
};

// A referrer is another site's URL, whose path can hold that site's own tokens, so only its origin is kept.
export const sanitizeReferrerUrl = (value: string | undefined): string | undefined => {
  const sanitized = sanitizeAttributionUrl(value, { keepAttributionParams: false });
  return sanitized ? `${new URL(sanitized).origin}/` : undefined;
};

/**
 * Parses the first-touch cookie. The cookie is written by browser code on any `infisical.com` site, so it is
 * untrusted: anything malformed is dropped rather than failing the login it rides along with.
 */
export const parseFirstTouchCookie = (raw: unknown): TSignupFirstTouch | undefined => {
  if (typeof raw !== "string" || !raw || raw.length > MAX_FIRST_TOUCH_COOKIE_LENGTH) return undefined;

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    try {
      json = JSON.parse(decodeURIComponent(raw));
    } catch {
      return undefined;
    }
  }

  const result = SignupFirstTouchSchema.safeParse(json);
  return result.success ? result.data : undefined;
};

// The infisical.com consent banner (c15t) stores the visitor's answer in this cookie on `.infisical.com`, as
// `c.necessary:1,c.marketing:1,i.t:...`. A category is listed only when granted, and the cookie only exists once the
// visitor has answered. Keep the parsing in step with `readMarketingConsent` in the frontend.
export const CONSENT_COOKIE_NAME = "c15t";
const MAX_CONSENT_COOKIE_LENGTH = 4096;

export enum MarketingConsent {
  Granted = "granted",
  Denied = "denied",
  // No answer recorded: a visitor outside the EU, where the banner never asks, or one who has not answered yet.
  Unknown = "unknown"
}

export const parseMarketingConsent = (raw: unknown): MarketingConsent => {
  if (typeof raw !== "string" || !raw || raw.length > MAX_CONSENT_COOKIE_LENGTH) return MarketingConsent.Unknown;

  const categories = raw
    .split(",")
    .map((pair) => pair.split(":"))
    .filter(([key]) => key.startsWith("c."));
  if (!categories.length) return MarketingConsent.Unknown;

  return categories.some(([key, value]) => key === "c.marketing" && value === "1")
    ? MarketingConsent.Granted
    : MarketingConsent.Denied;
};

// The IP address lets HubSpot place the contact, so it is sent only with marketing consent, or without an answer when
// a first-touch cookie exists, which is only ever written with consent or where the banner does not ask.
export const maySendSignupIpAddress = (consent: MarketingConsent, hasFirstTouch: boolean) =>
  consent === MarketingConsent.Granted || (consent === MarketingConsent.Unknown && hasFirstTouch);

/**
 * Returns the signup page to report as the HubSpot form's page, or undefined when the given URL is not on
 * this instance's own host (the value comes from the browser and must not let a caller name another site).
 */
export const resolveSignupPageUri = (pageUri: string | undefined, siteUrl: string): string | undefined => {
  const sanitized = sanitizeAttributionUrl(pageUri, { keepAttributionParams: true });
  if (!sanitized) return undefined;

  try {
    return new URL(sanitized).host === new URL(siteUrl).host ? sanitized : undefined;
  } catch {
    return undefined;
  }
};

// HubSpot rejects a whole submission that names a field without a matching contact property, so only add a
// field here once marketing has created its property. `liFatId` is captured but has no property yet.
export const buildHubSpotFirstTouchFields = (firstTouch: TSignupFirstTouch | undefined) => {
  if (!firstTouch) return [];

  const values: Record<string, string | undefined> = {
    utm_source: firstTouch.utmSource,
    utm_medium: firstTouch.utmMedium,
    utm_campaign: firstTouch.utmCampaign,
    utm_content: firstTouch.utmContent,
    utm_term: firstTouch.utmTerm,
    gclid: firstTouch.gclid,
    msclkid: firstTouch.msclkid,
    first_touch_referrer: sanitizeReferrerUrl(firstTouch.referrer),
    first_touch_landing_page: sanitizeAttributionUrl(firstTouch.landingPage, { keepAttributionParams: true })
  };

  return Object.entries(values)
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([name, value]) => ({ name, value }));
};

// Only an account this new can send its signup answer to HubSpot. The onboarding route takes any signed-in user, so
// without this an old account could rewrite its answer or submit the survey form over and over.
export const SIGNUP_SURVEY_MAX_ACCOUNT_AGE_MS = 24 * 60 * 60 * 1000;

export const isWithinSignupSurveyWindow = (userCreatedAt: Date, now: Date = new Date()) => {
  const age = now.getTime() - new Date(userCreatedAt).getTime();
  return age >= 0 && age <= SIGNUP_SURVEY_MAX_ACCOUNT_AGE_MS;
};

export const buildHubSpotSignupSurveyFields = ({
  email,
  attributionSource,
  attributionType
}: {
  email: string;
  attributionSource: string;
  attributionType: string;
}) => {
  const answer = attributionSource.replace(CONTROL_CHARACTERS, "").trim().slice(0, 512);
  if (!answer) return undefined;

  return [
    { name: "email", value: email },
    { name: "how_did_you_hear_about_us", value: answer },
    { name: "attribution_type", value: attributionType }
  ];
};
