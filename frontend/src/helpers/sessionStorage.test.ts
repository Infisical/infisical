import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionStorageKeys } from "@app/const";

import { consumeLoginRedirectUrl, storeLoginRedirectUrl } from "./sessionStorage";

const key = SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL;
const origin = "http://localhost:8080";
const destination = `${origin}/organizations/test/projects`;
const storage = new Map<string, string>();

describe("login continuation", () => {
  beforeEach(() => {
    storage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

    vi.stubGlobal("sessionStorage", {
      getItem: (storageKey: string) => storage.get(storageKey) ?? null,
      setItem: (storageKey: string, value: string) => storage.set(storageKey, value),
      removeItem: (storageKey: string) => storage.delete(storageKey)
    });

    vi.stubGlobal("window", {
      location: { origin, href: destination }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const save = (data: unknown, duration: number) => {
    storage.set(
      key,
      JSON.stringify({
        expiry: new Date(Date.now() + duration).toISOString(),
        data
      })
    );
  };

  it("stores the current URL with a five-minute expiry", () => {
    storeLoginRedirectUrl();

    expect(storage.get(key)).toBe(
      JSON.stringify({
        expiry: new Date(Date.now() + 300_000).toISOString(),
        data: destination
      })
    );
  });

  it("preserves the continuation after two minutes", () => {
    storeLoginRedirectUrl();
    vi.advanceTimersByTime(120_000);

    expect(consumeLoginRedirectUrl()).toBe(destination);
  });

  it("returns a valid continuation only once", () => {
    save(destination, 300_000);

    expect(consumeLoginRedirectUrl()).toBe(destination);
    expect(consumeLoginRedirectUrl()).toBeUndefined();
  });

  it("rejects a continuation at its expiry boundary", () => {
    storeLoginRedirectUrl();
    vi.advanceTimersByTime(300_000);

    expect(consumeLoginRedirectUrl()).toBeUndefined();
    expect(storage.has(key)).toBe(false);
  });

  it("rejects an expired continuation", () => {
    save(destination, -1000);

    expect(consumeLoginRedirectUrl()).toBeUndefined();
    expect(storage.has(key)).toBe(false);
  });

  it("handles a missing continuation", () => {
    expect(consumeLoginRedirectUrl()).toBeUndefined();
  });

  it("preserves query parameters and fragments", () => {
    const url = `${destination}?tab=secrets#details`;
    save(url, 300_000);

    expect(consumeLoginRedirectUrl()).toBe(url);
  });

  it.each([
    "https://example.com",
    "https://localhost:8080/projects",
    "http://localhost:8081/projects",
    // oxlint-disable-next-line no-script-url -- Intentionally invalid URL for validation testing.
    "javascript:void(0)",
    "blob:http://localhost:8080/test",
    "not a URL",
    ""
  ])("rejects invalid destination %s", (url) => {
    save(url, 300_000);

    expect(consumeLoginRedirectUrl()).toBeUndefined();
    expect(storage.has(key)).toBe(false);
  });

  it("rejects malformed JSON", () => {
    storage.set(key, "invalid JSON");

    expect(consumeLoginRedirectUrl()).toBeUndefined();
    expect(storage.has(key)).toBe(false);
  });

  it("rejects an invalid expiry", () => {
    storage.set(key, JSON.stringify({ expiry: "invalid date", data: destination }));

    expect(consumeLoginRedirectUrl()).toBeUndefined();
  });

  it("rejects a non-string destination", () => {
    save(123, 300_000);

    expect(consumeLoginRedirectUrl()).toBeUndefined();
  });
});
