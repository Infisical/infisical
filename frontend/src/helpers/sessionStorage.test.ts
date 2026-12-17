// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionStorageKeys } from "@app/const";

import {
  consumeLoginRedirectUrl,
  LOGIN_REDIRECT_TTL_SECONDS,
  saveLoginRedirectUrl
} from "./sessionStorage";

describe("login redirect continuation storage", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T10:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    sessionStorage.clear();
  });

  it("preserves a same-origin protected deep link across 5 minutes (300s) and consumes it once", () => {
    const target = `${window.location.origin}/organizations/org-1/pam/accounts/acc-9?tab=sessions#row`;
    expect(saveLoginRedirectUrl(target)).toBe(true);

    // Survives past the legacy 60s expiry window during SSO/MFA flows
    vi.advanceTimersByTime(180_000);

    expect(consumeLoginRedirectUrl({ organizationId: "org-1" })).toBe(
      "/organizations/org-1/pam/accounts/acc-9?tab=sessions#row"
    );
    expect(consumeLoginRedirectUrl({ organizationId: "org-1" })).toBeUndefined();
  });

  it("returns undefined once the TTL expires", () => {
    saveLoginRedirectUrl(`${window.location.origin}/organizations/org-1/projects`);
    vi.advanceTimersByTime(LOGIN_REDIRECT_TTL_SECONDS * 1000 + 1);

    expect(consumeLoginRedirectUrl({ organizationId: "org-1" })).toBeUndefined();
    expect(sessionStorage.getItem(SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL)).toBeNull();
  });

  it("discards org-scoped continuations when a different organization is manually selected", () => {
    saveLoginRedirectUrl(`${window.location.origin}/organizations/org-1/projects/proj-2/secrets`);

    expect(consumeLoginRedirectUrl({ organizationId: "org-2" })).toBeUndefined();
    expect(consumeLoginRedirectUrl({ organizationId: "org-1" })).toBeUndefined();
  });

  it("allows non-org-scoped continuations (such as OAuth consent and secret sharing) for any selected org", () => {
    const consentUrl = `${window.location.origin}/organization/oauth-consent?client_id=mcp&state=xyz`;
    saveLoginRedirectUrl(consentUrl);

    expect(consumeLoginRedirectUrl({ organizationId: "org-2" })).toBe(
      "/organization/oauth-consent?client_id=mcp&state=xyz"
    );
  });

  it("rejects cross-origin URLs, protocol-relative URLs, javascript URIs, and auth-loop paths", () => {
    const unsafeTargets = [
      "https://evil.example/organizations/org-1/projects",
      "//evil.example/organizations/org-1/projects",
      `${window.location.origin}//evil.example/phish`,
      `${window.location.origin}/\\evil.example/phish`,
      ["javascript", "alert(1)"].join(":"),
      `${window.location.origin}/login`,
      `${window.location.origin}/v4/login/select-organization`,
      `${window.location.origin}/cli-redirect?org_id=org-1`
    ];

    for (const target of unsafeTargets) {
      expect(saveLoginRedirectUrl(target)).toBe(false);

      sessionStorage.setItem(
        SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL,
        JSON.stringify({
          expiry: new Date("2026-12-07T10:05:00.000Z").toISOString(),
          data: target
        })
      );
      expect(consumeLoginRedirectUrl({ organizationId: "org-1" })).toBeUndefined();
    }
  });

  it("ignores malformed JSON or invalid expiry values safely", () => {
    sessionStorage.setItem(SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL, "{not-json");
    expect(consumeLoginRedirectUrl()).toBeUndefined();

    sessionStorage.setItem(
      SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL,
      JSON.stringify({ expiry: "invalid-date", data: "/organizations/org-1/projects" })
    );
    expect(consumeLoginRedirectUrl({ organizationId: "org-1" })).toBeUndefined();
  });
});
