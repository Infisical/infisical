// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://app.infisical.com/login"}
import { afterEach, describe, expect, test } from "vitest";

import { readConsentCookie } from "./consentCookie";

const setConsent = (value: string) => {
  document.cookie = `c15t=${value}; path=/`;
};

describe("readConsentCookie", () => {
  afterEach(() => {
    document.cookie = "c15t=; path=/; max-age=0";
  });

  test("reads each granted category from the c15t cookie", () => {
    setConsent("c.necessary:1,c.measurement:1,c.marketing:1,i.t:1765700000000");
    expect(readConsentCookie()).toEqual({ answered: true, marketing: true, measurement: true });
  });

  test("treats a listed answer without a category as rejected", () => {
    setConsent("c.necessary:1,i.t:1765700000000");
    expect(readConsentCookie()).toEqual({ answered: true, marketing: false, measurement: false });
  });

  test("reports no answer when the cookie is missing or holds no categories", () => {
    expect(readConsentCookie().answered).toBe(false);
    setConsent("i.t:1765700000000");
    expect(readConsentCookie().answered).toBe(false);
  });
});
