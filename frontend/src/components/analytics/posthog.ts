import type { BeforeSendFn, PostHog } from "posthog-js";
import posthog from "posthog-js";

import { envConfig } from "@app/config/env";

let postHogClient: PostHog | undefined;

const SENSITIVE_PARAM = /token|secret|password|key|code|state|session|auth/i;

const scrubUrl = (value: string) => {
  if (!/^(https?:\/\/|\/)/.test(value) || !/[?#]/.test(value)) return value;
  try {
    const url = new URL(value, window.location.origin);
    const sensitive = [...url.searchParams.keys()].filter((key) => SENSITIVE_PARAM.test(key));
    sensitive.forEach((key) => url.searchParams.delete(key));
    url.hash = "";
    const scrubbed = value.startsWith("/") ? `${url.pathname}${url.search}` : url.toString();
    return sensitive.length || value.includes("#") ? scrubbed : value;
  } catch {
    return value.replace(/[?#].*$/, "");
  }
};

const scrubUrls = (properties?: Record<string, unknown>) =>
  properties &&
  Object.fromEntries(
    Object.entries(properties).map(([key, value]) => [
      key,
      typeof value === "string" ? scrubUrl(value) : value
    ])
  );

// PostHog attaches the page URL to every event, and OAuth callbacks put credentials in the query.
const beforeSend: BeforeSendFn = (event) =>
  event && {
    ...event,
    properties: scrubUrls(event.properties) ?? event.properties,
    $set: scrubUrls(event.$set),
    $set_once: scrubUrls(event.$set_once)
  };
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
