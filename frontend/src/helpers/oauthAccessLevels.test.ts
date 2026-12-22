import { describe, expect, it } from "vitest";

import {
  getProductCapabilities,
  getProductGrantedScopes,
  getRequestedProductAccess
} from "./oauthAccessLevels";

const ALL_SCOPES = [
  "secrets:describe",
  "secrets:read",
  "secrets:write",
  "certificate-manager:read",
  "certificate-manager:write"
];

describe("getRequestedProductAccess", () => {
  it("offers No Access first for every requested product, even when only one is requested", () => {
    const products = getRequestedProductAccess(["secrets:read"]);
    expect(products.map(({ key }) => key)).toEqual(["secrets-management"]);
    expect(products[0].levels.map(({ level }) => level)).toEqual(["none", "read"]);
  });

  it("offers only the levels whose scopes were requested", () => {
    const [secrets, certificates] = getRequestedProductAccess(ALL_SCOPES);
    expect(secrets.levels.map(({ level }) => level)).toEqual(["none", "describe", "read", "full"]);
    expect(certificates.levels.map(({ level }) => level)).toEqual(["none", "read", "full"]);
    expect(getRequestedProductAccess(["certificate-manager:write"])).toEqual([]);
  });
});

describe("getProductGrantedScopes", () => {
  it("grants nothing at No Access and never a scope the application did not request", () => {
    const [secrets] = getRequestedProductAccess(["secrets:describe", "secrets:write"]);
    expect(getProductGrantedScopes(secrets, "none", ["secrets:describe", "secrets:write"])).toEqual(
      []
    );
    expect(getProductGrantedScopes(secrets, "full", ["secrets:describe", "secrets:write"])).toEqual(
      ["secrets:describe", "secrets:write"]
    );
  });
});

describe("getProductCapabilities", () => {
  it("marks a capability granted when any of its scopes is granted", () => {
    const [, certificates] = getRequestedProductAccess(ALL_SCOPES);
    const capabilities = getProductCapabilities(certificates, ["certificate-manager:read"]);
    expect(capabilities.filter(({ isGranted }) => isGranted)).toHaveLength(6);
    expect(capabilities.find(({ label }) => label === "Read certificate private keys")).toEqual({
      label: "Read certificate private keys",
      isSensitive: true,
      isGranted: false
    });
  });
});
