import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios";
import { describe, expect, it } from "vitest";

import { errorMessage, loadFailureMessage, serverErrorMessage } from "./toast";

const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;

const httpError = (status: number, data?: unknown) =>
  new AxiosError(
    `Request failed with status code ${status}`,
    AxiosError.ERR_BAD_REQUEST,
    config,
    {},
    data === undefined ? undefined : { status, statusText: "", headers: {}, config, data }
  );

describe("serverErrorMessage", () => {
  it("returns the server's message", () => {
    expect(
      serverErrorMessage(
        httpError(403, {
          message: "You need Admin or Operator access on this certificate policy."
        })
      )
    ).toBe("You need Admin or Operator access on this certificate policy.");
  });

  it("joins validation issues with their paths", () => {
    expect(
      serverErrorMessage(
        httpError(422, {
          message: [
            { path: ["role"], message: "Invalid enum value" },
            { path: [], message: "Required" },
            { path: ["actorId"], message: 42 }
          ]
        })
      )
    ).toBe("role: Invalid enum value; Required");
  });

  it.each([
    ["a response with no body", httpError(502)],
    ["an empty server message", httpError(500, { message: "" })],
    ["a non-string, non-array server message", httpError(500, { message: { code: 1 } })],
    ["validation issues with no readable message", httpError(422, { message: [{ path: ["a"] }] })],
    ["a network error", new AxiosError("Network Error", AxiosError.ERR_NETWORK, config)],
    ["a plain error", new Error("Network down")],
    ["a non-error", "boom"],
    ["undefined", undefined]
  ])("returns undefined for %s", (_label, error) => {
    expect(serverErrorMessage(error)).toBeUndefined();
  });
});

describe("loadFailureMessage", () => {
  it("shows the server's reason", () => {
    expect(loadFailureMessage(httpError(403, { message: "No access." }))).toBe("No access.");
  });

  it.each([
    ["a response with no body", httpError(502)],
    ["a network error", new AxiosError("Network Error", AxiosError.ERR_NETWORK, config)]
  ])("never shows the client's text for %s", (_label, error) => {
    expect(loadFailureMessage(error)).toBe("Try again in a moment.");
  });
});

describe("errorMessage", () => {
  it("returns the server's message instead of the client's status text", () => {
    const message = errorMessage(
      httpError(403, {
        message: "You need Admin or Operator access on this certificate policy."
      })
    );

    expect(message).toBe("You need Admin or Operator access on this certificate policy.");
    expect(message).not.toContain("Request failed with status code");
  });

  it("joins validation issues with their paths", () => {
    const message = errorMessage(
      httpError(422, {
        message: [
          { path: ["role"], message: "Invalid enum value" },
          { path: [], message: "Required" },
          { path: ["actorId"], message: 42 }
        ]
      })
    );

    expect(message).toBe("role: Invalid enum value; Required");
    expect(message).not.toContain("Request failed with status code");
  });

  it("falls back to the client's text when the response has no body", () => {
    expect(errorMessage(httpError(502))).toBe("Request failed with status code 502");
  });

  it("falls back to the client's text when the server message is empty", () => {
    expect(errorMessage(httpError(500, { message: "" }))).toBe(
      "Request failed with status code 500"
    );
  });

  it("returns a plain error's message", () => {
    expect(errorMessage(new Error("Network down"))).toBe("Network down");
  });

  it.each([undefined, null, "boom", { message: "not an error" }])(
    "returns undefined for %o",
    (value) => {
      expect(errorMessage(value)).toBeUndefined();
    }
  );
});
