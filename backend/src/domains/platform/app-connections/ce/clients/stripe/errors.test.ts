import { AxiosError } from "axios";
import { describe, expect, it } from "vitest";

import { ExternalSystemError } from "@app/domains/lib/errors";

import { stripeErrorMessage, stripeErrorStatus, throwStripeApiKeyManagementError } from "./errors";

const axiosErrorWith = (status: number, data: unknown) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment
    config: {} as any,
    data
  });

describe("stripe errors", () => {
  it("reads Stripe's own error message when there is one", () => {
    const error = axiosErrorWith(400, { error: { message: "Invalid permissions: nope" } });

    expect(stripeErrorMessage(error)).toBe("Invalid permissions: nope");
    expect(stripeErrorStatus(error)).toBe(400);
  });

  it("falls back to the axios message and handles plain errors", () => {
    expect(stripeErrorMessage(axiosErrorWith(500, undefined))).toBe("Request failed");
    expect(stripeErrorMessage(new Error("socket hang up"))).toBe("socket hang up");
    expect(stripeErrorStatus(new Error("socket hang up"))).toBeUndefined();
  });

  it("wraps an axios error as a Stripe management failure", () => {
    expect(() =>
      throwStripeApiKeyManagementError("acct_123", axiosErrorWith(403, { error: { message: "app removed" } }))
    ).toThrow(/Infisical cannot manage API keys on Stripe account 'acct_123'/);
  });

  it("rethrows a non-axios error as itself instead of blaming Stripe or the installed app", () => {
    const localError = new ExternalSystemError({ message: "Stripe is not configured on this instance." });

    expect(() => throwStripeApiKeyManagementError("acct_123", localError)).toThrow(localError);
  });
});
