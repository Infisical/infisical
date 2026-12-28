import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ConvexLookups } from "./lookups";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));

// ConvexClient.listDeployments, called with the connection the client was built with
const { listDeployments, loggerError } = vi.hoisted(() => ({
  listDeployments: vi.fn<(connection: unknown) => Promise<unknown>>(),
  loggerError: vi.fn()
}));

vi.mock("./client", () => ({
  ConvexClient: class {
    constructor(private readonly connection: unknown) {}

    listDeployments() {
      return listDeployments(this.connection);
    }
  }
}));

vi.mock("./errors", () => ({
  convexErrorMessage: (error: unknown) => (error instanceof Error ? error.message : "Unknown error")
}));

vi.mock("@app/lib/logger", () => ({
  logger: { error: loggerError, info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const CONNECTION_ID = "11111111-1111-4111-8111-111111111111";
const actor = { type: "user" } as unknown as TActorContext;
const appConnection = { id: CONNECTION_ID, credentials: { accessToken: "pat-token" } };

describe("ConvexLookups", () => {
  const getAppConnection = vi.fn();
  const service = new ConvexLookups(getAppConnection);

  beforeEach(() => {
    vi.clearAllMocks();
    getAppConnection.mockResolvedValue(appConnection);
  });

  it("returns deployments from Convex", async () => {
    const deployments = [{ name: "playful-otter-123", type: "prod" }];
    listDeployments.mockResolvedValue(deployments);

    await expect(service.listDeployments(CONNECTION_ID, actor)).resolves.toEqual(deployments);
    expect(getAppConnection).toHaveBeenCalledWith(AppConnectionProvider.Convex, CONNECTION_ID, actor);
    expect(listDeployments).toHaveBeenCalledWith(appConnection);
  });

  it("throws a Convex provider error instead of returning an empty list", async () => {
    listDeployments.mockRejectedValue(new Error("Convex API is unavailable"));

    await expect(service.listDeployments(CONNECTION_ID, actor)).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to list Convex deployments: Convex API is unavailable"
    });

    expect(loggerError).toHaveBeenCalledWith(
      expect.any(Error),
      `Failed to list Convex deployments [connectionId=${CONNECTION_ID}]`
    );
  });
});
