import { describe, expect, it } from "vitest";

import { DynamicSecretOAuthCallbackQueryParamsSchema } from "./callbackSchema";

describe("dynamic secret OAuth callback input", () => {
  it("keeps the values of a successful provider redirect", () => {
    const params = { code: "code", state: "state" };
    expect(DynamicSecretOAuthCallbackQueryParamsSchema.parse(params)).toEqual(params);
  });

  it("keeps the values of a refused consent", () => {
    const params = {
      state: "state",
      error: "access_denied",
      error_description: "The user denied access"
    };
    expect(DynamicSecretOAuthCallbackQueryParamsSchema.parse(params)).toEqual(params);
  });

  it("drops values exceeding the API's bounds", () => {
    const parsed = DynamicSecretOAuthCallbackQueryParamsSchema.parse({
      code: "x".repeat(4097),
      state: "x".repeat(2049),
      error: "x".repeat(1025),
      error_description: "x".repeat(4097)
    });
    expect(Object.values(parsed).every((value) => value === undefined)).toBe(true);
  });
});
