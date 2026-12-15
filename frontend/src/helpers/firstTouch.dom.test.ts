// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://app.infisical.com/login"}
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { FIRST_TOUCH_COOKIE_NAME } from "./firstTouch";

// The landing page is held in module state, so each test loads a fresh copy of the module.
let firstTouchModule: typeof import("./firstTouch");
const captureFirstTouch = () => firstTouchModule.captureFirstTouch();
const applyMarketingConsent = (granted: boolean) => firstTouchModule.applyMarketingConsent(granted);
const getFirstTouch = () => firstTouchModule.getFirstTouch();
const getSignupPageUri = () => firstTouchModule.getSignupPageUri();
const preserveFirstTouch = () => firstTouchModule.preserveFirstTouch();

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
  beforeEach(async () => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    envConfigMock.TELEMETRY_CAPTURING_ENABLED = true;
    vi.resetModules();
    firstTouchModule = await import("./firstTouch");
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

  test("records the landing page when the banner later reports consent, even after navigating", () => {
    window.history.replaceState(null, "", "/signup?utm_source=linkedin&token=secret");
    captureFirstTouch();
    expect(getFirstTouch()).toBeUndefined();

    window.history.replaceState(null, "", "/login");
    applyMarketingConsent(true);

    expect(getFirstTouch()).toEqual({
      utmSource: "linkedin",
      landingPage: "https://app.infisical.com/signup?utm_source=linkedin"
    });
  });

  test("never overwrites an existing first touch when consent arrives", () => {
    setCookie({ v: 1, utmSource: "google" });
    window.history.replaceState(null, "", "/signup?utm_source=linkedin");
    captureFirstTouch();

    applyMarketingConsent(true);

    expect(getFirstTouch()).toEqual({ utmSource: "google" });
  });

  test("deletes the first touch when the banner reports a rejection", () => {
    setCookie({ v: 1, utmSource: "google" });
    captureFirstTouch();

    applyMarketingConsent(false);

    expect(document.cookie).not.toContain(FIRST_TOUCH_COOKIE_NAME);
  });
});
