import { AxiosError, AxiosResponse } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

// `vi.mock` factories are hoisted above imports, so the spies they reference must come from `vi.hoisted`.
const { requestMock, loggerMock } = vi.hoisted(() => ({
  requestMock: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  loggerMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("@app/lib/config/request", () => ({ request: requestMock }));
vi.mock("@app/lib/logger", () => ({ logger: loggerMock }));

/* eslint-disable import/first */
import { BadRequestError } from "@app/lib/errors";

import { listBitbucketRepositories, listBitbucketWorkspaces } from "./bitbucket-connection-fns";
/* eslint-enable import/first */

const appConnection = {
  credentials: { email: "bot@example.com", apiToken: "token" }
} as never;

const axiosErrorWithStatus = (status: number, data?: unknown) =>
  new AxiosError("Request failed", undefined, undefined, undefined, { status, data, headers: {} } as AxiosResponse);

const page = (values: unknown[], next?: string) => ({ data: { values, next } });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("listBitbucketWorkspaces", () => {
  it("follows pagination beyond the first 100 memberships", async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ workspace: { slug: `ws-${i}` } }));
    const second = [{ workspace: { slug: "ws-100" } }, { workspace: { slug: "ws-101" } }];

    requestMock.get
      .mockResolvedValueOnce(page(first, "https://api.bitbucket.org/2.0/user/workspaces?page=2"))
      .mockResolvedValueOnce(page(second));

    const workspaces = await listBitbucketWorkspaces(appConnection);

    expect(workspaces).toHaveLength(102);
    expect(workspaces[0]).toEqual({ slug: "ws-0" });
    expect(workspaces.at(-1)).toEqual({ slug: "ws-101" });
    expect(requestMock.get).toHaveBeenCalledTimes(2);
    expect(requestMock.get.mock.calls[0][0]).toContain("pagelen=100");
    expect(requestMock.get.mock.calls[1][0]).toBe("https://api.bitbucket.org/2.0/user/workspaces?page=2");
  });

  it("keeps the search filter on the first request and still paginates", async () => {
    requestMock.get
      .mockResolvedValueOnce(page([{ workspace: { slug: "acme" } }], "https://api.bitbucket.org/2.0/user/workspaces?page=2"))
      .mockResolvedValueOnce(page([]));

    const workspaces = await listBitbucketWorkspaces(appConnection, "acm");

    expect(workspaces).toEqual([{ slug: "acme" }]);
    expect(requestMock.get.mock.calls[0][0]).toContain("q=");
    expect(requestMock.get.mock.calls[0][0]).toContain("pagelen=100");
    expect(requestMock.get).toHaveBeenCalledTimes(2);
  });

  it("translates a rate-limited request into a BadRequestError", async () => {
    requestMock.get.mockRejectedValue(axiosErrorWithStatus(429));

    await expect(listBitbucketWorkspaces(appConnection)).rejects.toThrow(BadRequestError);
  });

  it("warns when pagination stops at the page cap with more pages available", async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ workspace: { slug: `ws-${i}` } }));
    for (let p = 1; p <= 10; p += 1) {
      requestMock.get.mockResolvedValueOnce(
        page(fullPage, `https://api.bitbucket.org/2.0/user/workspaces?page=${p + 1}`)
      );
    }

    const workspaces = await listBitbucketWorkspaces(appConnection);

    expect(requestMock.get).toHaveBeenCalledTimes(10);
    expect(workspaces).toHaveLength(1000);
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("truncated after 10 pages"));
  });

  it("does not warn when pagination completes within the page cap", async () => {
    requestMock.get
      .mockResolvedValueOnce(page([{ workspace: { slug: "acme" } }], "https://api.bitbucket.org/2.0/user/workspaces?page=2"))
      .mockResolvedValueOnce(page([{ workspace: { slug: "beta" } }]));

    await listBitbucketWorkspaces(appConnection);

    expect(loggerMock.warn).not.toHaveBeenCalled();
  });
});

describe("listBitbucketRepositories", () => {
  it("follows pagination beyond the first 100 repositories", async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ slug: `repo-${i}` }));
    const second = [{ slug: "repo-100" }];

    requestMock.get
      .mockResolvedValueOnce(page(first, "https://api.bitbucket.org/2.0/repositories/acme?page=2"))
      .mockResolvedValueOnce(page(second));

    const repos = await listBitbucketRepositories(appConnection, "acme");

    expect(repos).toHaveLength(101);
    expect(repos.at(-1)).toEqual({ slug: "repo-100" });
    expect(requestMock.get).toHaveBeenCalledTimes(2);
    expect(requestMock.get.mock.calls[0][0]).toContain("/2.0/repositories/acme");
    expect(requestMock.get.mock.calls[0][0]).toContain("sort=slug");
    expect(requestMock.get.mock.calls[1][0]).toBe("https://api.bitbucket.org/2.0/repositories/acme?page=2");
  });

  it("encodes the workspace slug and keeps the search filter", async () => {
    requestMock.get.mockResolvedValue(page([{ slug: "api" }]));

    const repos = await listBitbucketRepositories(appConnection, "acme corp", "ap");

    expect(repos).toEqual([{ slug: "api" }]);
    expect(requestMock.get.mock.calls[0][0]).toContain("/2.0/repositories/acme%20corp");
    expect(requestMock.get.mock.calls[0][0]).toContain("q=");
  });

  it("translates a rate-limited request into a BadRequestError", async () => {
    requestMock.get.mockRejectedValue(axiosErrorWithStatus(429, { error: "rate limited" }));

    await expect(listBitbucketRepositories(appConnection, "acme")).rejects.toThrow(BadRequestError);
  });
});
