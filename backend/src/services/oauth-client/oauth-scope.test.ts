import { isValidOauthScope, OauthScope, parseOauthScopeString } from "./oauth-scope";

describe("parseOauthScopeString", () => {
  test("splits, trims, and de-duplicates recognized scopes", () => {
    const { granted, invalid } = parseOauthScopeString("  secrets:read   secrets:read ");
    expect(granted).toEqual([OauthScope.SecretsRead]);
    expect(invalid).toEqual([]);
  });

  test("separates unknown scopes as invalid", () => {
    const { granted, invalid } = parseOauthScopeString("secrets:read admin:everything");
    expect(granted).toEqual([OauthScope.SecretsRead]);
    expect(invalid).toEqual(["admin:everything"]);
  });

  test("empty / undefined input yields no scopes", () => {
    expect(parseOauthScopeString(undefined)).toEqual({ granted: [], invalid: [] });
    expect(parseOauthScopeString("")).toEqual({ granted: [], invalid: [] });
  });
});

describe("isValidOauthScope", () => {
  test("recognizes catalog scopes and rejects others", () => {
    expect(isValidOauthScope("secrets:read")).toBe(true);
    expect(isValidOauthScope("toString")).toBe(false);
    expect(isValidOauthScope("nope")).toBe(false);
  });
});
