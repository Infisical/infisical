import { describe, expect, it } from "vitest";

import { iisBindingKey, isSavedRowRemoved, privateKeyAccountKey } from "./pki-sync-saved-rows";

const shop = { siteName: "Shop", ipAddress: "*", port: 443, hostname: "shop.example.com" };

describe("a saved row taken out of the settings", () => {
  it("is found when a saved binding is gone or no longer matches", () => {
    expect(isSavedRowRemoved([shop], [], iisBindingKey)).toBe(true);
    expect(isSavedRowRemoved([shop], [{ ...shop, port: "8443" }], iisBindingKey)).toBe(true);
  });

  it("is not found for added rows, a never-saved form, or a change of case, spacing or number type", () => {
    expect(isSavedRowRemoved([shop], [shop, { ...shop, siteName: "Blog" }], iisBindingKey)).toBe(
      false
    );
    expect(isSavedRowRemoved(undefined, [shop], iisBindingKey)).toBe(false);
    expect(
      isSavedRowRemoved([shop], [{ ...shop, siteName: " shop ", port: "443" }], iisBindingKey)
    ).toBe(false);
  });

  it("compares accounts by name, ignoring case and spacing", () => {
    expect(
      isSavedRowRemoved(
        [{ identity: "CORP\\svc" }],
        [{ identity: " corp\\SVC " }],
        privateKeyAccountKey
      )
    ).toBe(false);
    expect(
      isSavedRowRemoved(
        [{ identity: "CORP\\svc" }],
        [{ identity: "CORP\\other" }],
        privateKeyAccountKey
      )
    ).toBe(true);
  });
});
