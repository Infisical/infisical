// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://app.infisical.com/login"}
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  captureFirstTouch,
  FIRST_TOUCH_COOKIE_NAME,
  getFirstTouch,
  preserveFirstTouch
} from "./firstTouch";

vi.mock("@app/components/analytics/posthog", () => ({ getPostHog: () => undefined }));

const envConfigMock = vi.hoisted(() => ({ TELEMETRY_CAPTURING_ENABLED: true }));
vi.mock("@app/config/env", () => ({ envConfig: envConfigMock }));

const clearCookie = () => {
  document.cookie = `${FIRST_TOUCH_COOKIE_NAME}=; domain=.infisical.com; path=/; max-age=0`;
  document.cookie = `${FIRST_TOUCH_COOKIE_NAME}=; path=/; max-age=0`;
};

const setCookie = (value: object) => {
  document.cookie = `${FIRST_TOUCH_COOKIE_NAME}=${encodeURIComponent(JSON.stringify(value))}; path=/`;
};

// Node 25+ defines its own `localStorage` global, which shadows jsdom's and is unusable without
// `--localstorage-file`, so the tests bring their own.
const createMemoryStorage = (): Storage => {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => {
      items.delete(key);
    },
    setItem: (key, value) => {
      items.set(key, String(value));
    }
  };
};

describe("captureFirstTouch after an OAuth return", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    envConfigMock.TELEMETRY_CAPTURING_ENABLED = true;
  });

  afterEach(() => {
    clearCookie();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test("restores the copy saved before the redirect instead of recording the return page", () => {
    setCookie({
      v: 1,
      utmSource: "google",
      landingPage: "https://infisical.com/pricing?utm_source=google"
    });
    preserveFirstTouch();
    clearCookie();

    captureFirstTouch();

    expect(getFirstTouch()).toEqual({
      utmSource: "google",
      landingPage: "https://infisical.com/pricing?utm_source=google"
    });
  });

  test("ignores a saved copy older than an OAuth round trip", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setCookie({ v: 1, utmSource: "old-campaign" });
    preserveFirstTouch();
    clearCookie();
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);

    captureFirstTouch();

    expect(getFirstTouch()).toEqual({ landingPage: "https://app.infisical.com/login" });
  });

  test("records and sends nothing when telemetry is off", () => {
    envConfigMock.TELEMETRY_CAPTURING_ENABLED = false;

    captureFirstTouch();

    expect(document.cookie).not.toContain(FIRST_TOUCH_COOKIE_NAME);
    expect(getFirstTouch()).toBeUndefined();
  });

  test("records the current page when nothing was saved", () => {
    captureFirstTouch();

    expect(getFirstTouch()).toEqual({ landingPage: "https://app.infisical.com/login" });
  });
});
