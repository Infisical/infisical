import { beforeEach, describe, expect, it, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { TConvexConnection } from "../../models/providers/convex/convex-connection-types";
import { ConvexClient } from "./client";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));

const { get, loggerWarn } = vi.hoisted(() => ({ get: vi.fn(), loggerWarn: vi.fn() }));

vi.mock("@app/lib/logger", () => ({ logger: { warn: loggerWarn, error: vi.fn() } }));

vi.mock("@app/lib/validator", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  safeRequest: { get }
}));

const BASE_URL = "https://api.convex.dev";
const HEADERS = { Authorization: "Bearer pat-token", Accept: "application/json" };

const connection = { credentials: { accessToken: "pat-token" } } as unknown as TConvexConnection;

const deployment = (name: string, kind = "cloud") => ({
  kind,
  name,
  deploymentType: "prod",
  ...(kind === "cloud" ? { deploymentUrl: `https://${name}.convex.cloud` } : {})
});

describe("ConvexClient.listDeployments", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("lists the cloud deployments of every team, following each team's cursor", async () => {
    get.mockImplementation(async (url: string, { params }: { params?: { cursor?: string } } = {}) => {
      if (url === `${BASE_URL}/api/dashboard/teams`) return { data: [{ id: 1 }, { id: 2 }] };
      if (url === `${BASE_URL}/v1/teams/1/list_deployments` && !params?.cursor) {
        return { data: { items: [deployment("first-one-1")], pagination: { hasMore: true, nextCursor: "page-2" } } };
      }
      if (url === `${BASE_URL}/v1/teams/1/list_deployments` && params?.cursor === "page-2") {
        return {
          data: { items: [deployment("first-two-2"), deployment("local-3", "local")], pagination: { hasMore: false } }
        };
      }
      if (url === `${BASE_URL}/v1/teams/2/list_deployments`) {
        return { data: { items: [deployment("second-one-4")], pagination: { hasMore: false } } };
      }
      throw new Error(`unexpected GET ${url}`);
    });

    await expect(new ConvexClient(connection).listDeployments()).resolves.toEqual([
      { name: "first-one-1", type: "prod" },
      { name: "first-two-2", type: "prod" },
      { name: "second-one-4", type: "prod" }
    ]);
    expect(get).toHaveBeenCalledWith(`${BASE_URL}/v1/teams/1/list_deployments`, {
      headers: HEADERS,
      params: { limit: 100, cursor: "page-2" }
    });
  });

  it("fails instead of returning a partial list when the page cap is reached", async () => {
    get.mockImplementation(async (url: string) =>
      url.endsWith("/api/dashboard/teams")
        ? { data: [{ id: 1 }] }
        : { data: { items: [], pagination: { hasMore: true, nextCursor: "again" } } }
    );

    await expect(new ConvexClient(connection).listDeployments()).rejects.toThrow("exceeds the listing cap");
  });

  it("keeps the deployments of the teams that answer and logs the team that failed", async () => {
    get.mockImplementation(async (url: string) => {
      if (url === `${BASE_URL}/api/dashboard/teams`) return { data: [{ id: 1 }, { id: 2 }] };
      if (url === `${BASE_URL}/v1/teams/1/list_deployments`) throw new Error("Forbidden");
      return { data: { items: [deployment("second-one-4")], pagination: { hasMore: false } } };
    });

    await expect(new ConvexClient(connection).listDeployments()).resolves.toEqual([
      { name: "second-one-4", type: "prod" }
    ]);
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith({ error: "Forbidden" }, expect.stringContaining("[teamId=1]"));
  });

  it("fails when every team fails", async () => {
    get.mockImplementation(async (url: string) => {
      if (url === `${BASE_URL}/api/dashboard/teams`) return { data: [{ id: 1 }, { id: 2 }] };
      throw new Error(`Forbidden ${url}`);
    });

    await expect(new ConvexClient(connection).listDeployments()).rejects.toThrow("Forbidden");
    expect(loggerWarn).toHaveBeenCalledTimes(2);
  });

  it("returns an empty list when the token has no teams", async () => {
    get.mockResolvedValue({ data: [] });

    await expect(new ConvexClient(connection).listDeployments()).resolves.toEqual([]);
  });
});

describe("ConvexClient.getDeploymentUrl", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("asks Convex for the deployment's URL with the connection's token", async () => {
    get.mockResolvedValue({ data: deployment("playful-otter-123") });

    await expect(new ConvexClient(connection).getDeploymentUrl("playful-otter-123")).resolves.toBe(
      "https://playful-otter-123.convex.cloud"
    );
    expect(get).toHaveBeenCalledWith(`${BASE_URL}/v1/deployments/playful-otter-123`, { headers: HEADERS });
  });

  it("refuses a deployment without a URL", async () => {
    get.mockResolvedValue({ data: deployment("local-1", "local") });

    await expect(new ConvexClient(connection).getDeploymentUrl("local-1")).rejects.toBeInstanceOf(RuleViolationError);
  });
});
