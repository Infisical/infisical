import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { RateLimitError } from "@app/lib/errors";

import { TChecklyConnectionConfig } from "../../models/providers/checkly/checkly-connection-types";
import { CHECKLY_VARIABLES_MAX_PAGES, CHECKLY_VARIABLES_PAGE_SIZE, ChecklyClient } from "./client";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));
vi.mock("@app/lib/config/request", () => ({ createRequestClient: () => ({ request: requestMock }) }));

describe("Checkly retry exhaustion", () => {
  const connection = { method: "api-key", credentials: { apiKey: "test-token" } } as TChecklyConnectionConfig;
  const write = () =>
    new ChecklyClient(connection).createVariable("account", { key: "KEY", value: "value", locked: true, secret: true });
  beforeEach(() => {
    vi.useFakeTimers();
    requestMock.mockReset();
  });
  afterEach(() => vi.useRealTimers());
  it("rejects a write after three retries instead of returning the 429 payload", async () => {
    requestMock.mockResolvedValue({ status: 429, headers: {}, data: { error: "rate limited" } });
    const assertion = expect(write()).rejects.toBeInstanceOf(RateLimitError);
    await vi.runAllTimersAsync();
    await assertion;
    expect(requestMock).toHaveBeenCalledTimes(4);
  });
  it("returns the successful write response when a retry recovers", async () => {
    const data = { key: "KEY" };
    requestMock
      .mockResolvedValueOnce({ status: 429, headers: {}, data: {} })
      .mockResolvedValue({ status: 200, headers: {}, data });
    const result = write();
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(data);
    expect(requestMock).toHaveBeenCalledTimes(2);
  });
  it("preserves non-rate-limit request failures", async () => {
    const error = new Error("connection reset");
    requestMock.mockRejectedValue(error);
    await expect(write()).rejects.toBe(error);
    expect(requestMock).toHaveBeenCalledTimes(1);
  });
});

describe("ChecklyClient.listAllVariables", () => {
  const connection = { method: "api-key", credentials: { apiKey: "test-token" } } as TChecklyConnectionConfig;
  const variablesOf = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ key: `KEY_${index}`, value: "v", locked: true, secret: true }));

  const serve = (total: number) => {
    const all = variablesOf(total);
    requestMock.mockImplementation(async ({ params }: { params: { limit: number; page: number } }) => ({
      status: 200,
      headers: {},
      data: all.slice((params.page - 1) * params.limit, params.page * params.limit)
    }));
    return all;
  };

  beforeEach(() => {
    requestMock.mockReset();
  });

  it.each([
    [0, 1],
    [49, 1],
    [50, 2],
    [51, 2],
    [120, 3],
    [CHECKLY_VARIABLES_MAX_PAGES * CHECKLY_VARIABLES_PAGE_SIZE, CHECKLY_VARIABLES_MAX_PAGES + 1]
  ])("reads %i variables in %i requests", async (total, requests) => {
    const all = serve(total);

    await expect(new ChecklyClient(connection).listAllVariables("account")).resolves.toEqual(all);
    expect(requestMock).toHaveBeenCalledTimes(requests);
    expect((requestMock.mock.calls as [{ params: unknown }][]).map(([config]) => config.params)).toEqual(
      Array.from({ length: requests }, (_, index) => ({ limit: CHECKLY_VARIABLES_PAGE_SIZE, page: index + 1 }))
    );
  });

  it("refuses to return a partial list when one variable exceeds the page cap", async () => {
    serve(CHECKLY_VARIABLES_MAX_PAGES * CHECKLY_VARIABLES_PAGE_SIZE + 1);

    await expect(new ChecklyClient(connection).listAllVariables("account")).rejects.toBeInstanceOf(RuleViolationError);
    expect(requestMock).toHaveBeenCalledTimes(CHECKLY_VARIABLES_MAX_PAGES + 1);
  });
});
