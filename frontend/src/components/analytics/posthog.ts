import type { BeforeSendFn, CaptureResult, PostHog, Properties } from "posthog-js";
import posthog from "posthog-js";

import { envConfig } from "@app/config/env";

let postHogClient: PostHog | undefined;

const SENSITIVE_PARAM =
  /token|secret|password|key|code|state|session|auth|email|username|^(redirect_uri|search|to)$/i;
const SENSITIVE_PATH = /\/(mfa-session|shared\/secret|secret-request\/secret)\/[^/?#]+/gi;

const safeDecodeURI = (value: string) => {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
};

const scrubUrl = (value: string): string => {
  if (!/^(https?:\/\/|\/|\?)/.test(value)) return value;
  const decoded = safeDecodeURI(value);
  const redacted =
    decoded.search(SENSITIVE_PATH) === -1 ? value : decoded.replace(SENSITIVE_PATH, "/$1/:id");
  if (!/[?#]/.test(redacted)) return redacted;
  try {
    const url = new URL(redacted, window.location.origin);
    const sensitive = [...url.searchParams.keys()].filter((key) => SENSITIVE_PARAM.test(key));
    sensitive.forEach((key) => url.searchParams.delete(key));
    const nested = [...url.searchParams].filter(([, param]) => scrubUrl(param) !== param);
    nested.forEach(([key, param]) => url.searchParams.set(key, scrubUrl(param)));
    url.hash = "";
    if (!sensitive.length && !nested.length && !redacted.includes("#")) return redacted;
    if (redacted.startsWith("?")) return url.search;
    return redacted.startsWith("/") ? `${url.pathname}${url.search}` : url.toString();
  } catch {
    return redacted.replace(/[?#].*$/, "");
  }
};

const scrubValue = (value: unknown, dropSensitiveKeys = false): unknown => {
  if (typeof value === "string") return scrubUrl(value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, dropSensitiveKeys));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !dropSensitiveKeys || !SENSITIVE_PARAM.test(key))
        .map(([key, nested]) => [key, scrubValue(nested, dropSensitiveKeys)])
    );
  }
  return value;
};

const scrubUrls = (properties?: Record<string, unknown>) =>
  properties && (scrubValue(properties) as Record<string, unknown>);

// Feature flag requests send the stored first-touch URLs without passing through before_send.
const scrubStoredAttribution = (client: PostHog) => {
  ["$initial_person_info", "$initial_referrer_info"].forEach((key) => {
    const stored: unknown = client.persistence?.get_property(key);
    if (!stored || typeof stored !== "object") return;
    const scrubbed = scrubValue(stored, true);
    if (JSON.stringify(scrubbed) !== JSON.stringify(stored)) {
      client.persistence?.set_property(key, scrubbed);
    }
  });
};

// PostHog attaches page URLs to every event, and some pages carry credentials in the query or path.
const beforeSend: BeforeSendFn = (event) => {
  if (postHogClient) scrubStoredAttribution(postHogClient);
  return (
    event && {
      ...event,
      properties: scrubUrls(event.properties) ?? event.properties,
      $set: scrubUrls(event.$set),
      $set_once: scrubUrls(event.$set_once)
    }
  );
};

let initializationAttempted = false;

const PAGE_URL_PROPERTY = /^\$.*(url|pathname|referrer|referring_domain)$/;

const withoutPageUrls = (properties?: Properties) =>
  properties &&
  Object.fromEntries(Object.entries(properties).filter(([key]) => !PAGE_URL_PROPERTY.test(key)));

// Feedback carries its own route-level page, and v4 events need only their own properties, so the
// concrete URL (OAuth codes, resource names, folder paths) stays out of both.
const scrubPageUrls = (result: CaptureResult | null) =>
  result && (result.event === "survey sent" || result.event.startsWith("V4 "))
    ? {
        ...result,
        properties: withoutPageUrls(result.properties) ?? {},
        $set: withoutPageUrls(result.$set),
        $set_once: withoutPageUrls(result.$set_once)
      }
    : result;

export const isPostHogEnabled = () =>
  typeof window !== "undefined" &&
  envConfig.ENV === "production" &&
  envConfig.TELEMETRY_CAPTURING_ENABLED &&
  Boolean(envConfig.POSTHOG_API_KEY);

export const initPostHog = (): PostHog | undefined => {
  if (initializationAttempted) return postHogClient;

  initializationAttempted = true;

  try {
    if (!isPostHogEnabled()) return undefined;

    // Every automatic capture is pinned off here rather than left unset: the options
    // defaulting to `undefined` fall back to the PostHog project's remote config, so a
    // toggle in the PostHog UI would otherwise start collecting without a code change.
    posthog.init(envConfig.POSTHOG_API_KEY!, {
      api_host: envConfig.POSTHOG_HOST,
      persistence: "localStorage+cookie",
      autocapture: false,
      rageclick: false,
      capture_pageview: false,
      capture_pageleave: false,
      capture_dead_clicks: false,
      capture_heatmaps: false,
      capture_performance: false,
      capture_exceptions: false,
      disable_scroll_properties: true,
      disable_session_recording: true,
      disable_surveys: true,
      disable_conversations: true,
      disable_web_experiments: true,
      disable_external_dependency_loading: true,
      before_send: (event) => scrubPageUrls(beforeSend(event))
    });
    postHogClient = posthog;
    scrubStoredAttribution(posthog);
  } catch (error) {
    console.error("PostHog initialization failed", error);
  }

  return postHogClient;
};

export const getPostHog = () => postHogClient ?? initPostHog();
