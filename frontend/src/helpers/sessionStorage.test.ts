import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionStorageKeys } from "@app/const";

import {
  consumeLoginRedirectUrl,
  peekLoginRedirectUrl,
  resolveOrganizationLoginNavigation,
  storeLoginRedirectUrl
} from "./sessionStorage";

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
    "//example.com/path",
    "http://user:password@localhost:8080/projects",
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

  it("does not consume the destination before MFA completes", () => {
    save(destination, 300_000);
    expect(
      resolveOrganizationLoginNavigation({ organizationId: "test", isMfaEnabled: true })
    ).toEqual({
      kind: "mfa"
    });
    expect(storage.has(key)).toBe(true);
    vi.advanceTimersByTime(120_000);
    expect(
      resolveOrganizationLoginNavigation({ organizationId: "test", isMfaEnabled: false })
    ).toEqual({
      kind: "continuation",
      href: destination
    });
    expect(storage.has(key)).toBe(false);
  });

  it("chooses exactly one destination after manual selection", () => {
    save(destination, 300_000);
    const options = { organizationId: "test", isMfaEnabled: false };
    expect(resolveOrganizationLoginNavigation(options)).toEqual({
      kind: "continuation",
      href: destination
    });
    expect(resolveOrganizationLoginNavigation(options)).toEqual({ kind: "projects" });
  });

  it("falls back to Projects after expiry without retaining the destination", () => {
    save(destination, 300_000);
    vi.advanceTimersByTime(300_000);
    expect(
      resolveOrganizationLoginNavigation({ organizationId: "test", isMfaEnabled: false })
    ).toEqual({ kind: "projects" });
    expect(storage.has(key)).toBe(false);
  });

  it("does not let an explicit redirect for a different organization override the selected organization", () => {
    save(destination, 300_000);
    expect(
      resolveOrganizationLoginNavigation({
        organizationId: "test",
        isMfaEnabled: false,
        redirectTo: "/organizations/other/projects"
      })
    ).toEqual({ kind: "continuation", href: destination });
  });

  it("keeps the CLI callback ahead of a saved browser destination", () => {
    save(destination, 300_000);
    expect(
      resolveOrganizationLoginNavigation({
        organizationId: "test",
        isMfaEnabled: false,
        callbackPort: 12345,
        needsFactorSetup: true
      })
    ).toEqual({ kind: "cli", callbackPort: 12345 });
    expect(storage.has(key)).toBe(true);
  });

  it("keeps MFA recovery factor setup ahead of the continuation", () => {
    save(destination, 300_000);
    expect(
      resolveOrganizationLoginNavigation({
        organizationId: "test",
        isMfaEnabled: false,
        needsFactorSetup: true,
        redirectTo: "/organizations/test/settings"
      })
    ).toEqual({ kind: "factor-setup" });
    expect(storage.has(key)).toBe(true);
  });

  it("keeps an explicit redirect ahead of the stored continuation", () => {
    save(destination, 300_000);
    const redirectTo = "/organizations/test/settings?selectedTab=authentication";
    expect(
      resolveOrganizationLoginNavigation({
        organizationId: "test",
        isMfaEnabled: false,
        redirectTo
      })
    ).toEqual({ kind: "explicit", href: redirectTo });
    expect(storage.has(key)).toBe(true);
  });

  it.each(["/organizations/other/projects", "/v4/organizations/other/projects"])(
    "discards a destination for a different selected organization: %s",
    (path) => {
      save(`${origin}${path}`, 300_000);
      expect(
        resolveOrganizationLoginNavigation({ organizationId: "test", isMfaEnabled: false })
      ).toEqual({ kind: "projects" });
      expect(storage.has(key)).toBe(false);
    }
  );

  it.each([
    "/v4/organizations/test/projects?tab=secrets#details",
    "/organization/oauth-consent?client_id=example&state=test-state",
    "/shared/secret/example",
    "/v4/shared/secret/example"
  ])("preserves matching or unscoped continuations: %s", (path) => {
    const url = `${origin}${path}`;
    save(url, 300_000);
    expect(
      resolveOrganizationLoginNavigation({ organizationId: "test", isMfaEnabled: false })
    ).toEqual({ kind: "continuation", href: url });
  });

  it.each([
    "/login",
    "/v4/login/select-organization",
    "/signup/sso",
    "/cli-redirect",
    "/account-recovery-reset",
    "/organizations/none"
  ])("does not replace a valid continuation with an auth hand-off: %s", (path) => {
    storeLoginRedirectUrl(destination);
    storeLoginRedirectUrl(`${origin}${path}`);
    expect(consumeLoginRedirectUrl()).toBe(destination);
    save(`${origin}${path}`, 300_000);
    expect(consumeLoginRedirectUrl()).toBeUndefined();
  });

  it("stores the requested router path rather than the previous browser URL", () => {
    storeLoginRedirectUrl("/organization/oauth-consent?state=test-state");
    expect(consumeLoginRedirectUrl()).toBe(`${origin}/organization/oauth-consent?state=test-state`);
  });

  it("keeps an absolute same-origin destination even when its path starts with two slashes", () => {
    const url = `${origin}//example.com/path`;
    save(url, 300_000);
    const result = consumeLoginRedirectUrl();
    expect(result).toBe(url);
    expect(new URL(result ?? "").origin).toBe(origin);
  });

  it("does not replace an existing continuation with a cross-origin URL", () => {
    storeLoginRedirectUrl(destination);
    storeLoginRedirectUrl("https://example.com/projects");
    expect(consumeLoginRedirectUrl()).toBe(destination);
  });

  it("can inspect a continuation without consuming it during route setup", () => {
    save(destination, 300_000);
    expect(peekLoginRedirectUrl()).toBe(destination);
    expect(peekLoginRedirectUrl()).toBe(destination);
    expect(consumeLoginRedirectUrl("test")).toBe(destination);
    expect(peekLoginRedirectUrl()).toBeUndefined();
  });

  it("does not interrupt login when browser storage is unavailable", () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new Error("Storage unavailable");
      },
      setItem: () => {
        throw new Error("Storage unavailable");
      }
    });
    expect(() => storeLoginRedirectUrl()).not.toThrow();
    expect(consumeLoginRedirectUrl()).toBeUndefined();
  });
});
