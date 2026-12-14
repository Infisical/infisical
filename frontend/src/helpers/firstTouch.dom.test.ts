// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://app.infisical.com/login"}
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  captureFirstTouch,
  FIRST_TOUCH_COOKIE_NAME,
  getFirstTouch,
  getSignupPageUri,
  preserveFirstTouch
} from "./firstTouch";

const envConfigMock = vi.hoisted(() => ({ TELEMETRY_CAPTURING_ENABLED: true }));
vi.mock("@app/config/env", () => ({ envConfig: envConfigMock }));

const clearCookie = () => {
  document.cookie = `${FIRST_TOUCH_COOKIE_NAME}=; domain=.infisical.com; path=/; max-age=0`;
  document.cookie = `${FIRST_TOUCH_COOKIE_NAME}=; path=/; max-age=0`;
};

const setConsent = (value: string) => {
  document.cookie = `c15t=${value}; path=/`;
};

const GRANTED = "c.necessary:1,c.marketing:1,i.t:1765700000000";
const DENIED = "c.necessary:1,i.t:1765700000000";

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
    document.cookie = "c15t=; path=/; max-age=0";
    window.history.replaceState(null, "", "/login");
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
    setConsent(GRANTED);

    captureFirstTouch();

    expect(getFirstTouch()).toEqual({ landingPage: "https://app.infisical.com/login" });
  });

  test("records and sends nothing when telemetry is off", () => {
    envConfigMock.TELEMETRY_CAPTURING_ENABLED = false;

    captureFirstTouch();

    expect(document.cookie).not.toContain(FIRST_TOUCH_COOKIE_NAME);
    expect(getFirstTouch()).toBeUndefined();
  });

  test("records the current page when nothing was saved and marketing is granted", () => {
    setConsent(GRANTED);

    captureFirstTouch();

    expect(getFirstTouch()).toEqual({ landingPage: "https://app.infisical.com/login" });
  });

  test("records nothing new without a consent answer, but uses the marketing site's cookie", () => {
    captureFirstTouch();
    expect(getFirstTouch()).toBeUndefined();

    setCookie({ v: 1, utmSource: "google" });
    expect(getFirstTouch()).toEqual({ utmSource: "google" });
  });

  test("records nothing from a page inside the app", () => {
    setConsent(GRANTED);
    window.history.replaceState(null, "", "/organizations/org-1/projects");

    captureFirstTouch();

    expect(getFirstTouch()).toBeUndefined();
  });

  test("deletes the cookie and the saved copy, and sends nothing, when marketing is rejected", () => {
    setCookie({ v: 1, utmSource: "google" });
    preserveFirstTouch();
    setConsent(DENIED);

    preserveFirstTouch();
    captureFirstTouch();

    expect(document.cookie).not.toContain(FIRST_TOUCH_COOKIE_NAME);
    expect(localStorage.length).toBe(0);
    expect(getFirstTouch()).toBeUndefined();
    expect(getSignupPageUri()).toBeUndefined();
  });
});
