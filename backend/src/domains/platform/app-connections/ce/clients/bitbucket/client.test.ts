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
import { RuleViolationError } from "@app/domains/lib/errors";

import { BitbucketClient } from "./client";
/* eslint-enable import/first */

const client = new BitbucketClient({ credentials: { email: "bot@example.com", apiToken: "token" } });

const axiosErrorWithStatus = (status: number, data?: unknown) =>
  new AxiosError("Request failed", undefined, undefined, undefined, { status, data, headers: {} } as AxiosResponse);

const page = (values: unknown[], next?: string) => ({ data: { values, next } });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("BitbucketClient.listWorkspaces", () => {
  it("follows pagination beyond the first 100 memberships", async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ workspace: { slug: `ws-${i}` } }));
    const second = [{ workspace: { slug: "ws-100" } }, { workspace: { slug: "ws-101" } }];

    requestMock.get
      .mockResolvedValueOnce(page(first, "https://api.bitbucket.org/2.0/user/workspaces?page=2"))
      .mockResolvedValueOnce(page(second));

    const workspaces = await client.listWorkspaces();

    expect(workspaces).toHaveLength(102);
    expect(workspaces[0]).toEqual({ slug: "ws-0" });
    expect(workspaces.at(-1)).toEqual({ slug: "ws-101" });
    expect(requestMock.get).toHaveBeenCalledTimes(2);
    expect(requestMock.get.mock.calls[0][0]).toContain("pagelen=100");
    expect(requestMock.get.mock.calls[1][0]).toBe("https://api.bitbucket.org/2.0/user/workspaces?page=2");
  });

  it("keeps the search filter on the first request and still paginates", async () => {
    requestMock.get
      .mockResolvedValueOnce(
        page([{ workspace: { slug: "acme" } }], "https://api.bitbucket.org/2.0/user/workspaces?page=2")
      )
      .mockResolvedValueOnce(page([]));

    const workspaces = await client.listWorkspaces("acm");

    expect(workspaces).toEqual([{ slug: "acme" }]);
    expect(requestMock.get.mock.calls[0][0]).toContain("q=");
    expect(requestMock.get.mock.calls[0][0]).toContain("pagelen=100");
    expect(requestMock.get).toHaveBeenCalledTimes(2);
  });

  it("translates a rate-limited request into a RuleViolationError", async () => {
    requestMock.get.mockRejectedValue(axiosErrorWithStatus(429));

    await expect(client.listWorkspaces()).rejects.toThrow(RuleViolationError);
  });

  it("warns when pagination stops at the page cap with more pages available", async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ workspace: { slug: `ws-${i}` } }));
    for (let p = 1; p <= 10; p += 1) {
      requestMock.get.mockResolvedValueOnce(
        page(fullPage, `https://api.bitbucket.org/2.0/user/workspaces?page=${p + 1}`)
      );
    }

    const workspaces = await client.listWorkspaces();

    expect(requestMock.get).toHaveBeenCalledTimes(10);
    expect(workspaces).toHaveLength(1000);
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining("truncated after 10 pages"));
  });

  it("does not warn when pagination completes within the page cap", async () => {
    requestMock.get
      .mockResolvedValueOnce(
        page([{ workspace: { slug: "acme" } }], "https://api.bitbucket.org/2.0/user/workspaces?page=2")
      )
      .mockResolvedValueOnce(page([{ workspace: { slug: "beta" } }]));

    await client.listWorkspaces();

    expect(loggerMock.warn).not.toHaveBeenCalled();
  });

  it("does not follow a next link that points outside the Bitbucket API origin", async () => {
    requestMock.get.mockResolvedValueOnce(
      page([{ workspace: { slug: "acme" } }], "https://evil.example/2.0/user/workspaces?page=2")
    );

    const workspaces = await client.listWorkspaces();

    expect(workspaces).toEqual([{ slug: "acme" }]);
    expect(requestMock.get).toHaveBeenCalledTimes(1);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("does not point at https://api.bitbucket.org")
    );
  });

  it("does not follow a next link that is not a URL", async () => {
    requestMock.get.mockResolvedValueOnce(page([{ workspace: { slug: "acme" } }], "not-a-url"));

    const workspaces = await client.listWorkspaces();

    expect(workspaces).toEqual([{ slug: "acme" }]);
    expect(requestMock.get).toHaveBeenCalledTimes(1);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining("does not point at https://api.bitbucket.org")
    );
  });
});

describe("BitbucketClient.listRepositories", () => {
  it("follows pagination beyond the first 100 repositories", async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ slug: `repo-${i}` }));
    const second = [{ slug: "repo-100" }];

    requestMock.get
      .mockResolvedValueOnce(page(first, "https://api.bitbucket.org/2.0/repositories/acme?page=2"))
      .mockResolvedValueOnce(page(second));

    const repos = await client.listRepositories("acme");

    expect(repos).toHaveLength(101);
    expect(repos.at(-1)).toEqual({ slug: "repo-100" });
    expect(requestMock.get).toHaveBeenCalledTimes(2);
    expect(requestMock.get.mock.calls[0][0]).toContain("/2.0/repositories/acme");
    expect(requestMock.get.mock.calls[0][0]).toContain("sort=slug");
    expect(requestMock.get.mock.calls[1][0]).toBe("https://api.bitbucket.org/2.0/repositories/acme?page=2");
  });

  it("encodes the workspace slug and keeps the search filter", async () => {
    requestMock.get.mockResolvedValue(page([{ slug: "api" }]));

    const repos = await client.listRepositories("acme corp", "ap");

    expect(repos).toEqual([{ slug: "api" }]);
    expect(requestMock.get.mock.calls[0][0]).toContain("/2.0/repositories/acme%20corp");
    expect(requestMock.get.mock.calls[0][0]).toContain("q=");
  });

  it("translates a rate-limited request into a RuleViolationError", async () => {
    requestMock.get.mockRejectedValue(axiosErrorWithStatus(429, { error: "rate limited" }));

    await expect(client.listRepositories("acme")).rejects.toThrow(RuleViolationError);
  });
});
