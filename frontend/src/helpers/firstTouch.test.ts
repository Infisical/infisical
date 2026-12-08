import { describe, expect, test } from "vitest";

import { sanitizeAttributionUrl, sanitizeReferrerUrl } from "./firstTouch";

describe("sanitizeAttributionUrl", () => {
  test("keeps only attribution params and drops tokens, credentials and the fragment", () => {
    expect(
      sanitizeAttributionUrl(
        "https://user:pass@app.infisical.com/signup/sso?token=secret&utm_source=google&msclkid=m#frag",
        true
      )
    ).toBe("https://app.infisical.com/signup/sso?utm_source=google&msclkid=m");
  });

  test("drops every query param for a referrer", () => {
    expect(sanitizeAttributionUrl("https://www.google.com/search?q=infisical", false)).toBe(
      "https://www.google.com/search"
    );
  });

  test("rejects non-http and oversized URLs", () => {
    expect(sanitizeAttributionUrl("ftp://files.example.com/x", true)).toBeUndefined();
    expect(sanitizeAttributionUrl(`https://a.com/${"a".repeat(3000)}`, true)).toBeUndefined();
    expect(sanitizeAttributionUrl(42, true)).toBeUndefined();
  });
});

describe("sanitizeAttributionUrl on app hosts", () => {
  test("drops a path that can carry a bearer ID, such as a shared secret link", () => {
    expect(
      sanitizeAttributionUrl("https://app.infisical.com/shared/secret/abc123?utm_source=x", true)
    ).toBe("https://app.infisical.com/?utm_source=x");
    expect(sanitizeAttributionUrl("https://us.infisical.com/v4/shared/secret/abc123", false)).toBe(
      "https://us.infisical.com/"
    );
  });

  test("keeps public entry pages and marketing site paths", () => {
    expect(sanitizeAttributionUrl("https://app.infisical.com/v4/login", true)).toBe(
      "https://app.infisical.com/v4/login"
    );
    expect(sanitizeAttributionUrl("https://infisical.com/pricing", true)).toBe(
      "https://infisical.com/pricing"
    );
  });
});

describe("sanitizeReferrerUrl", () => {
  test("keeps only the referring site's origin", () => {
    expect(sanitizeReferrerUrl("https://partner.example/private/invite/token123?x=1")).toBe(
      "https://partner.example/"
    );
    expect(sanitizeReferrerUrl("javascript-free://x")).toBeUndefined();
  });
});
