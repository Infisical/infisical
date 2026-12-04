import { describe, expect, test } from "vitest";

import { sanitizeAttributionUrl } from "./firstTouch";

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
