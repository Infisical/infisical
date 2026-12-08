import type { CaptureResult, PostHog, Properties } from "posthog-js";
import posthog from "posthog-js";

import { envConfig } from "@app/config/env";

let postHogClient: PostHog | undefined;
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
      before_send: scrubPageUrls
    });
    postHogClient = posthog;
  } catch (error) {
    console.error("PostHog initialization failed", error);
  }

  return postHogClient;
};

export const getPostHog = () => postHogClient ?? initPostHog();
