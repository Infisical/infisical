import { envConfig } from "@app/config/env";

import { isInfisicalCloud } from "./platform";

// The cookie format is shared with the marketing site, which writes the same cookie on `.infisical.com`.
// Change it on both sides together, and keep the bounds in step with `SignupFirstTouchSchema` in the backend.
export const FIRST_TOUCH_COOKIE_NAME = "infisical_first_touch";
const FIRST_TOUCH_STORAGE_KEY = "infisical__first-touch";
const FIRST_TOUCH_COOKIE_MAX_AGE_SECONDS = 90 * 24 * 60 * 60;
// The backup only has to outlive an OAuth round trip. Kept longer, it would bring back a campaign whose cookie expired.
const FIRST_TOUCH_STORAGE_TTL_MS = 60 * 60 * 1000;
const FIRST_TOUCH_VERSION = 1;

const MAX_VALUE_LENGTH = 256;
const MAX_URL_LENGTH = 2048;
const MAX_COOKIE_LENGTH = 4096;

const ATTRIBUTION_PARAMS = {
  utm_source: "utmSource",
  utm_medium: "utmMedium",
  utm_campaign: "utmCampaign",
  utm_content: "utmContent",
  utm_term: "utmTerm",
  gclid: "gclid",
  msclkid: "msclkid",
  li_fat_id: "liFatId"
} as const;

type TAttributionValueKey = (typeof ATTRIBUTION_PARAMS)[keyof typeof ATTRIBUTION_PARAMS];

export type TFirstTouch = Partial<Record<TAttributionValueKey, string>> & {
  referrer?: string;
  landingPage?: string;
};

// Returns from these hosts are part of a login, not where the visitor came from.
const IGNORED_REFERRER_HOSTS = ["accounts.google.com", "github.com", "gitlab.com"];

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/g;

// The infisical.com consent banner (c15t) stores the visitor's answer in this cookie on `.infisical.com`, as
// `c.necessary:1,c.marketing:1,i.t:...`. A category is listed only when granted, and the cookie only exists once the
// visitor has answered. Keep the parsing in step with `parseMarketingConsent` in the backend.
const CONSENT_COOKIE_NAME = "c15t";

type TMarketingConsent = "granted" | "denied" | "unknown";

const readMarketingConsent = (): TMarketingConsent => {
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${CONSENT_COOKIE_NAME}=([^;]*)`));
  if (!match?.[1] || match[1].length > MAX_COOKIE_LENGTH) return "unknown";

  const categories = match[1]
    .split(",")
    .map((pair) => pair.split(":"))
    .filter(([key]) => key.startsWith("c."));
  if (!categories.length) return "unknown";

  return categories.some(([key, value]) => key === "c.marketing" && value === "1")
    ? "granted"
    : "denied";
};

// Attribution follows the instance's telemetry setting, the same one PostHog follows.
const isAttributionEnabled = () => isInfisicalCloud() && envConfig.TELEMETRY_CAPTURING_ENABLED;

const cleanValue = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(CONTROL_CHARACTERS, "").trim().slice(0, MAX_VALUE_LENGTH);
  return cleaned || undefined;
};

// App URLs can carry a bearer ID in the path (a shared secret link opens with no account), so on an app host only
// these public entry pages keep their path; every other app page is reduced to its origin. Marketing pages on
// infisical.com and external referrers keep their path.
const APP_ATTRIBUTION_PATHS = new Set([
  "/",
  "/login",
  "/signup",
  "/signup/sso",
  "/signupinvite",
  "/shared/new"
]);

const isAppHost = (hostname: string) =>
  hostname.endsWith(".infisical.com") && hostname !== "www.infisical.com";

const isAppAttributionPath = (pathname: string) =>
  APP_ATTRIBUTION_PATHS.has(pathname.replace(/^\/v4(?=\/|$)/, "").replace(/\/+$/, "") || "/");

const getAttributionPath = ({ hostname, pathname }: URL) => {
  if (!isAppHost(hostname)) return pathname;
  return isAppAttributionPath(pathname) ? pathname : "/";
};

/**
 * Reduces a URL to origin, path and (optionally) the attribution query params. App URLs carry invite tokens and
 * verification codes in their query strings, so nothing else may be stored or sent.
 */
export const sanitizeAttributionUrl = (
  value: unknown,
  keepAttributionParams: boolean
): string | undefined => {
  if (typeof value !== "string" || !value || value.length > MAX_URL_LENGTH) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;

  const sanitized = new URL(`${parsed.origin}${getAttributionPath(parsed)}`);
  if (keepAttributionParams) {
    Object.keys(ATTRIBUTION_PARAMS).forEach((param) => {
      const paramValue = cleanValue(parsed.searchParams.get(param));
      if (paramValue) sanitized.searchParams.set(param, paramValue);
    });
  }

  const result = sanitized.toString();
  return result.length > MAX_URL_LENGTH ? undefined : result;
};

// A referrer is another site's URL, whose path can hold that site's own tokens, so only its origin is kept.
export const sanitizeReferrerUrl = (value: unknown): string | undefined => {
  const sanitized = sanitizeAttributionUrl(value, false);
  return sanitized ? `${new URL(sanitized).origin}/` : undefined;
};

const sanitizeFirstTouch = (value: unknown): TFirstTouch | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;

  const firstTouch: TFirstTouch = {};
  Object.values(ATTRIBUTION_PARAMS).forEach((key) => {
    const cleaned = cleanValue(raw[key]);
    if (cleaned) firstTouch[key] = cleaned;
  });

  const referrer = sanitizeReferrerUrl(raw.referrer);
  if (referrer) firstTouch.referrer = referrer;
  const landingPage = sanitizeAttributionUrl(raw.landingPage, true);
  if (landingPage) firstTouch.landingPage = landingPage;

  return Object.keys(firstTouch).length ? firstTouch : undefined;
};

const buildFirstTouch = (
  landingUrl: string,
  referrer: string | undefined
): TFirstTouch | undefined => {
  let parsed: URL;
  try {
    parsed = new URL(landingUrl);
  } catch {
    return undefined;
  }

  const raw: Record<string, string | undefined> = { landingPage: landingUrl };
  Object.entries(ATTRIBUTION_PARAMS).forEach(([param, key]) => {
    raw[key] = parsed.searchParams.get(param) ?? undefined;
  });

  if (referrer) {
    try {
      const referrerHost = new URL(referrer).hostname;
      if (referrerHost !== parsed.hostname && !IGNORED_REFERRER_HOSTS.includes(referrerHost)) {
        raw.referrer = referrer;
      }
    } catch {
      // ignore an unparseable referrer
    }
  }

  return sanitizeFirstTouch(raw);
};

const readCookie = (): TFirstTouch | undefined => {
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${FIRST_TOUCH_COOKIE_NAME}=([^;]*)`));
  if (!match?.[1] || match[1].length > MAX_COOKIE_LENGTH) return undefined;
  try {
    return sanitizeFirstTouch(JSON.parse(decodeURIComponent(match[1])));
  } catch {
    return undefined;
  }
};

const readStoredFirstTouch = (): TFirstTouch | undefined => {
  try {
    const stored = localStorage.getItem(FIRST_TOUCH_STORAGE_KEY);
    if (!stored) return undefined;

    const { savedAt, firstTouch } = JSON.parse(stored) as {
      savedAt?: unknown;
      firstTouch?: unknown;
    };
    const age = typeof savedAt === "number" ? Date.now() - savedAt : NaN;
    if (!(age >= 0 && age <= FIRST_TOUCH_STORAGE_TTL_MS)) {
      localStorage.removeItem(FIRST_TOUCH_STORAGE_KEY);
      return undefined;
    }
    return sanitizeFirstTouch(firstTouch);
  } catch {
    return undefined;
  }
};

const writeCookie = (firstTouch: TFirstTouch) => {
  const value = encodeURIComponent(JSON.stringify({ v: FIRST_TOUCH_VERSION, ...firstTouch }));
  if (value.length > MAX_COOKIE_LENGTH) return;
  document.cookie = `${FIRST_TOUCH_COOKIE_NAME}=${value}; domain=.infisical.com; path=/; max-age=${FIRST_TOUCH_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax; Secure`;
};

const clearFirstTouch = () => {
  // A host-only cookie of the same name would survive deleting the shared one, so both are cleared.
  document.cookie = `${FIRST_TOUCH_COOKIE_NAME}=; domain=.infisical.com; path=/; max-age=0; SameSite=Lax; Secure`;
  document.cookie = `${FIRST_TOUCH_COOKIE_NAME}=; path=/; max-age=0; SameSite=Lax; Secure`;
  localStorage.removeItem(FIRST_TOUCH_STORAGE_KEY);
};

/**
 * Keeps the first-touch cookie, shared with every infisical.com site, in line with the visitor's consent. With
 * marketing consent it records where the visitor first came from, once, from a public entry page; an existing cookie is
 * never overwritten, so the first visit wins. A rejection deletes it. Without an answer nothing new is recorded, since
 * the marketing site already records visitors the banner does not ask. Infisical Cloud with telemetry on only.
 */
export const captureFirstTouch = (): void => {
  try {
    if (!isAttributionEnabled()) return;

    const consent = readMarketingConsent();
    if (consent === "denied") {
      clearFirstTouch();
      return;
    }
    if (readCookie()) return;

    // A return from OAuth can find the cookie cleared; the copy saved before the redirect is the real first touch.
    // That copy was made from a cookie that already existed, so restoring it needs no new consent.
    const firstTouch =
      readStoredFirstTouch() ??
      (consent === "granted" && isAppAttributionPath(window.location.pathname)
        ? buildFirstTouch(window.location.href, document.referrer || undefined)
        : undefined);
    if (firstTouch) writeCookie(firstTouch);
  } catch {
    // attribution must never break the app
  }
};

/**
 * Returns the first-touch data to send with a signup, falling back to the copy saved before an OAuth redirect.
 * Infisical Cloud with telemetry on, and no marketing rejection, only.
 */
export const getFirstTouch = (): TFirstTouch | undefined => {
  try {
    if (!isAttributionEnabled() || readMarketingConsent() === "denied") return undefined;
    return readCookie() ?? readStoredFirstTouch();
  } catch {
    return undefined;
  }
};

/**
 * Saves the first-touch data to localStorage so it survives OAuth redirects that clear cookies. Call this
 * before navigating away for OAuth.
 */
export const preserveFirstTouch = (): void => {
  try {
    if (!isAttributionEnabled() || readMarketingConsent() === "denied") return;
    const firstTouch = readCookie();
    if (firstTouch) {
      localStorage.setItem(
        FIRST_TOUCH_STORAGE_KEY,
        JSON.stringify({ savedAt: Date.now(), firstTouch })
      );
    }
  } catch {
    // attribution must never break the app
  }
};

/**
 * The current page, reduced to what is safe to send as the signup page. Infisical Cloud with telemetry on, and no
 * marketing rejection, only.
 */
export const getSignupPageUri = (): string | undefined =>
  isAttributionEnabled() && readMarketingConsent() !== "denied"
    ? sanitizeAttributionUrl(window.location.href, true)
    : undefined;
