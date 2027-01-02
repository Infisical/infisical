import { describe, expect, test } from "vitest";

import { rateLimitEnabledSchema, resolveRateLimitEnabled } from "./env";

describe("RATE_LIMIT_ENABLED", () => {
  test("leaves rate limiting to Infisical Cloud in production when unset", () => {
    const override = rateLimitEnabledSchema.parse(undefined);

    expect(override).toBeUndefined();
    expect(resolveRateLimitEnabled({ override, isProductionMode: true, isCloud: true })).toBe(true);
    expect(resolveRateLimitEnabled({ override, isProductionMode: true, isCloud: false })).toBe(false);
    expect(resolveRateLimitEnabled({ override, isProductionMode: false, isCloud: true })).toBe(false);
  });

  test("turns rate limiting on for a self-hosted instance when true", () => {
    const override = rateLimitEnabledSchema.parse("true");

    expect(resolveRateLimitEnabled({ override, isProductionMode: true, isCloud: false })).toBe(true);
  });

  test("turns rate limiting off on Infisical Cloud when false", () => {
    const override = rateLimitEnabledSchema.parse("false");

    expect(resolveRateLimitEnabled({ override, isProductionMode: true, isCloud: true })).toBe(false);
  });

  test("refuses a value other than true or false instead of guessing", () => {
    expect(rateLimitEnabledSchema.safeParse("yes").success).toBe(false);
  });
});
