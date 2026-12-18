import { describe, expect, it } from "vitest";

import { DynamicSecretOAuthCallbackQueryParamsSchema } from "./oauthConnection";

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

  it("drops a code or state longer than the API accepts", () => {
    const parsed = DynamicSecretOAuthCallbackQueryParamsSchema.parse({
      code: "x".repeat(4097),
      state: "x".repeat(257)
    });
    expect(parsed.code).toBeUndefined();
    expect(parsed.state).toBeUndefined();
  });

  it("shortens long provider errors to the API's limits instead of dropping them", () => {
    const parsed = DynamicSecretOAuthCallbackQueryParamsSchema.parse({
      state: "id.random",
      error: "e".repeat(300),
      error_description: "d".repeat(1500)
    });
    expect(parsed.error).toHaveLength(256);
    expect(parsed.error_description).toHaveLength(1024);
  });
});
