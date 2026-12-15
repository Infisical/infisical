/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { AxiosError, AxiosResponse } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `vi.mock` factories are hoisted above imports, so the spy they reference must come from `vi.hoisted`.
const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));

vi.mock("@app/lib/config/request", () => ({
  request: { request: (...args: unknown[]) => (requestMock as any)(...args) },
  isRetryableRequestError: vi.fn(() => false)
}));
vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

/* eslint-disable import/first */
import { isRetryableRequestError } from "@app/lib/config/request";

import {
  BUILDKITE_REQUIRED_SCOPES,
  buildkiteRequest,
  listBuildkiteItems,
  validateBuildkiteConnectionCredentials
} from "./buildkite-connection-fns";
/* eslint-enable import/first */

const config = { app: "buildkite", method: "api-token", credentials: { apiToken: "bkua_token" } } as any;

const axiosErrorWithStatus = (status: number, data?: unknown, headers: Record<string, string> = {}) =>
  new AxiosError("Request failed", undefined, undefined, undefined, { status, data, headers } as AxiosResponse);

describe("validateBuildkiteConnectionCredentials", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("accepts a token with every scope a sync needs", async () => {
    requestMock.mockResolvedValue({ data: { scopes: [...BUILDKITE_REQUIRED_SCOPES, "read_builds"] }, headers: {} });

    await expect(validateBuildkiteConnectionCredentials(config)).resolves.toEqual(config.credentials);
    expect(requestMock.mock.calls[0][0]).toMatchObject({ url: "/v2/access-token", method: "GET" });
  });

  it("names the scopes a token is missing", async () => {
    requestMock.mockResolvedValue({
      data: { scopes: ["read_organizations", "read_clusters", "read_pipelines"] },
      headers: {}
    });

    await expect(validateBuildkiteConnectionCredentials(config)).rejects.toThrow(
      "The Buildkite API access token is missing the read_secrets_details, write_secrets scopes."
    );
  });

  it("explains a rejected token", async () => {
    requestMock.mockRejectedValue(axiosErrorWithStatus(401, { message: "Authentication required." }));

    await expect(validateBuildkiteConnectionCredentials(config)).rejects.toThrow(
      "Unable to validate Buildkite connection: Buildkite rejected the API access token"
    );
  });
});

describe("listBuildkiteItems", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("follows the next link until the last page", async () => {
    requestMock
      .mockResolvedValueOnce({ data: [{ id: "a" }], headers: { link: '<https://x?page=2>; rel="next"' } })
      .mockResolvedValueOnce({ data: [{ id: "b" }], headers: { link: '<https://x?page=1>; rel="prev"' } });

    await expect(listBuildkiteItems("bkua_token", "/v2/organizations")).resolves.toEqual([{ id: "a" }, { id: "b" }]);
    expect(requestMock.mock.calls.map(([options]) => options.params)).toEqual([
      { page: 1, per_page: 100 },
      { page: 2, per_page: 100 }
    ]);
  });
});

describe("buildkiteRequest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("waits for the rate limit the 429 names to reset, plus jitter, before retrying", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    requestMock
      .mockRejectedValueOnce(
        axiosErrorWithStatus(
          429,
          { scope: "rest_user", reset: 12 },
          { "ratelimit-user-reset": "12", "ratelimit-reset": "40" }
        )
      )
      .mockResolvedValueOnce({ data: "ok", headers: {} });

    const response = buildkiteRequest(
      "bkua_token",
      { method: "GET", path: "/v2/organizations" },
      { waitOnRateLimit: true }
    );

    // 12 seconds to the reset, 1 more to be past it, and a quarter of that as jitter
    await vi.advanceTimersByTimeAsync(16_000);
    expect(requestMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(250);
    await expect(response).resolves.toMatchObject({ data: "ok" });
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it("waits at least a few seconds when the limit resets right away", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    requestMock
      .mockRejectedValueOnce(axiosErrorWithStatus(429, { reset: 0 }))
      .mockResolvedValueOnce({ data: "ok", headers: {} });

    const response = buildkiteRequest(
      "bkua_token",
      { method: "GET", path: "/v2/organizations" },
      { waitOnRateLimit: true }
    );

    await vi.advanceTimersByTimeAsync(2_999);
    expect(requestMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await expect(response).resolves.toMatchObject({ data: "ok" });
  });

  it("waits a whole number of milliseconds, which the sync's lock extension requires", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.123456);
    requestMock.mockRejectedValue(axiosErrorWithStatus(429, { reset: 12 }));
    const beforeRateLimitWait = vi.fn(async () => {
      throw new Error("stop");
    });

    await expect(
      buildkiteRequest(
        "bkua_token",
        { method: "GET", path: "/v2/organizations" },
        { waitOnRateLimit: true, beforeRateLimitWait }
      )
    ).rejects.toThrow("stop");
    const [[delayMs]] = beforeRateLimitWait.mock.calls as unknown as [[number]];
    expect(Number.isInteger(delayMs)).toBe(true);
  });

  it("runs the hook with the wait's length before waiting, and stops without waiting when it rejects", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    requestMock.mockRejectedValue(axiosErrorWithStatus(429, { reset: 12 }));
    const beforeRateLimitWait = vi.fn(async () => {
      throw new Error("lock lost");
    });

    await expect(
      buildkiteRequest(
        "bkua_token",
        { method: "GET", path: "/v2/organizations" },
        { waitOnRateLimit: true, beforeRateLimitWait }
      )
    ).rejects.toThrow("lock lost");
    expect(beforeRateLimitWait).toHaveBeenCalledWith(16_250);
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it("lets the client retry a failed read, but never a create Buildkite may already have saved", async () => {
    vi.mocked(isRetryableRequestError).mockReturnValueOnce(true);
    requestMock.mockResolvedValue({ data: {}, headers: {} });
    const networkError = new AxiosError("socket hang up", "ECONNRESET");

    await buildkiteRequest("bkua_token", { method: "GET", path: "/v2/organizations" });
    await buildkiteRequest("bkua_token", { method: "POST", path: "/v2/secrets", data: {} });

    const [read, create] = requestMock.mock.calls.map(([options]) => options["axios-retry"].retryCondition);
    expect(read(networkError)).toBe(true);
    expect(create(networkError)).toBe(false);
  });

  it("fails on a 429 straight away unless asked to wait", async () => {
    requestMock.mockRejectedValue(axiosErrorWithStatus(429, { reset: 12 }));

    await expect(buildkiteRequest("bkua_token", { method: "GET", path: "/v2/organizations" })).rejects.toThrow(
      "Request failed"
    );
    expect(requestMock).toHaveBeenCalledTimes(1);
  });
});
