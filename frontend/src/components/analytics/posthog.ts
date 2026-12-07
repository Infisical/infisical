import type { BeforeSendFn, PostHog } from "posthog-js";
import posthog from "posthog-js";

import { envConfig } from "@app/config/env";

let postHogClient: PostHog | undefined;

// v4 events need only their own properties; page URLs can hold OAuth codes or resource names.
const V4_DROPPED_KEYS = new Set([
  "$current_url",
  "$pathname",
  "$referrer",
  "$referring_domain",
  "$initial_current_url",
  "$initial_pathname",
  "$initial_referrer",
  "$initial_referring_domain"
]);

const withoutUrls = (properties?: Record<string, unknown>) =>
  properties &&
  Object.fromEntries(Object.entries(properties).filter(([key]) => !V4_DROPPED_KEYS.has(key)));

const beforeSend: BeforeSendFn = (event) =>
  event?.event.startsWith("V4 ")
    ? {
        ...event,
        properties: withoutUrls(event.properties) ?? event.properties,
        $set: withoutUrls(event.$set),
        $set_once: withoutUrls(event.$set_once)
      }
    : event;

let initializationAttempted = false;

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
      before_send: beforeSend
    });
    postHogClient = posthog;
  } catch (error) {
    console.error("PostHog initialization failed", error);
  }

  return postHogClient;
};

export const getPostHog = () => postHogClient ?? initPostHog();
