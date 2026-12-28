import { AxiosError, AxiosHeaders, AxiosResponse } from "axios";
import { describe, expect, it } from "vitest";

import { signInStartMessage } from "./useOAuthAuthorize";

const apiError = (data: unknown) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    data,
    status: 400,
    statusText: "Bad Request",
    headers: {},
    config: { headers: new AxiosHeaders() }
  } as AxiosResponse);

describe("signInStartMessage", () => {
  it("asks for the client secret in the form's words when the API requires it", () => {
    expect(
      signInStartMessage(
        apiError({
          message: "This OAuth app's token endpoint needs a client secret, so send 'clientSecret'.",
          details: { field: "clientSecret", required: true }
        })
      )
    ).toBe("Enter your OAuth app's client secret, then authorize again.");
  });

  it("keeps the API's own message for any other refusal, including one that names the secret", () => {
    const message =
      "The provider now signs in through a different issuer, so the saved client secret wasn't sent. Enter it again to continue.";
    expect(signInStartMessage(apiError({ message, details: { field: "clientSecret" } }))).toBe(
      message
    );
    expect(signInStartMessage(apiError({ message: "Server URL is not reachable." }))).toBe(
      "Server URL is not reachable."
    );
  });

  it("returns nothing for an error that isn't from the API", () => {
    expect(signInStartMessage(new Error("network down"))).toBeNull();
  });
});
