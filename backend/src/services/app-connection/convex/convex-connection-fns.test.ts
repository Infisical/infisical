import { AxiosError } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BadRequestError, UnauthorizedError } from "@app/lib/errors";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";

import { ConvexConnectionMethod } from "./convex-connection-enums";
import {
  getConvexAdminKeyDeployment,
  getConvexDeploymentUrl,
  getConvexErrorMessage,
  listConvexDeployments,
  validateConvexConnectionCredentials
} from "./convex-connection-fns";
import { TConvexAccessTokenConnection, TConvexConnection, TConvexConnectionConfig } from "./convex-connection-types";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));

const { get, loggerWarn } = vi.hoisted(() => ({ get: vi.fn(), loggerWarn: vi.fn() }));

vi.mock("@app/lib/logger", () => ({ logger: { warn: loggerWarn, error: vi.fn() } }));

vi.mock("@app/lib/validator", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  safeRequest: { get }
}));

const BASE_URL = "https://api.convex.dev";
const HEADERS = { Authorization: "Bearer pat-token", Accept: "application/json" };

const connection = { credentials: { accessToken: "pat-token" } } as unknown as TConvexAccessTokenConnection;

const ADMIN_KEY = "convex-self-hosted|01a2b3c4";
const adminKeyCredentials = { deploymentUrl: "https://convex.example.com/", adminKey: ADMIN_KEY };
const adminKeyConnection = {
  method: ConvexConnectionMethod.AdminKey,
  credentials: adminKeyCredentials
} as unknown as TConvexConnection;
const adminKeyConfig = (adminKey = ADMIN_KEY) =>
  ({
    app: AppConnection.Convex,
    method: ConvexConnectionMethod.AdminKey,
    credentials: { ...adminKeyCredentials, adminKey },
    orgId: "org-id"
  }) as TConvexConnectionConfig;

const deployment = (name: string, kind = "cloud") => ({
  kind,
  name,
  deploymentType: "prod",
  ...(kind === "cloud" ? { deploymentUrl: `https://${name}.convex.cloud` } : {})
});

describe("listConvexDeployments", () => {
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

    await expect(listConvexDeployments(connection)).resolves.toEqual([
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

    await expect(listConvexDeployments(connection)).rejects.toThrow("exceeds the listing cap");
  });

  it("keeps the deployments of the teams that answer and logs the team that failed", async () => {
    get.mockImplementation(async (url: string) => {
      if (url === `${BASE_URL}/api/dashboard/teams`) return { data: [{ id: 1 }, { id: 2 }] };
      if (url === `${BASE_URL}/v1/teams/1/list_deployments`) throw new Error("Forbidden");
      return { data: { items: [deployment("second-one-4")], pagination: { hasMore: false } } };
    });

    await expect(listConvexDeployments(connection)).resolves.toEqual([{ name: "second-one-4", type: "prod" }]);
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith({ error: "Forbidden" }, expect.stringContaining("[teamId=1]"));
  });

  it("fails when every team fails", async () => {
    get.mockImplementation(async (url: string) => {
      if (url === `${BASE_URL}/api/dashboard/teams`) return { data: [{ id: 1 }, { id: 2 }] };
      throw new Error(`Forbidden ${url}`);
    });

    await expect(listConvexDeployments(connection)).rejects.toThrow("Forbidden");
    expect(loggerWarn).toHaveBeenCalledTimes(2);
  });

  it("returns an empty list when the token has no teams", async () => {
    get.mockResolvedValue({ data: [] });

    await expect(listConvexDeployments(connection)).resolves.toEqual([]);
  });

  it("lists the one deployment an admin key belongs to without calling Convex", async () => {
    await expect(listConvexDeployments(adminKeyConnection)).resolves.toEqual([
      { name: "convex-self-hosted", type: "self-hosted" }
    ]);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("getConvexAdminKeyDeployment", () => {
  it("reads the deployment a key starts with", () => {
    expect(getConvexAdminKeyDeployment("my-app-prod|01abc")).toEqual({ name: "my-app-prod", type: "self-hosted" });
    expect(getConvexAdminKeyDeployment("prod:happy-otter-123|eyJ")).toEqual({ name: "happy-otter-123", type: "prod" });
  });

  it("finds no deployment in a key without one", () => {
    expect(getConvexAdminKeyDeployment("01abc")).toBeUndefined();
    expect(getConvexAdminKeyDeployment("|01abc")).toBeUndefined();
    expect(getConvexAdminKeyDeployment("prod:|01abc")).toBeUndefined();
  });
});

describe("validateConvexConnectionCredentials with an admin key", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("lists the deployment's environment variables with the admin key", async () => {
    get.mockResolvedValue({ data: { environmentVariables: {} } });

    await expect(validateConvexConnectionCredentials(adminKeyConfig())).resolves.toEqual(adminKeyCredentials);
    expect(get).toHaveBeenCalledTimes(1);
    const [url, options] = get.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toBe("https://convex.example.com/api/v1/list_environment_variables");
    expect(options.headers).toEqual({ Authorization: `Convex ${ADMIN_KEY}`, Accept: "application/json" });
  });

  it("refuses a key without its deployment name before calling Convex", async () => {
    await expect(validateConvexConnectionCredentials(adminKeyConfig("01a2b3c4"))).rejects.toBeInstanceOf(
      BadRequestError
    );
    expect(get).not.toHaveBeenCalled();
  });

  it("passes on what Convex answered when it refuses the key", async () => {
    const error = new AxiosError("Request failed with status code 401");
    error.response = {
      status: 401,
      data: { code: "BadAdminKey", message: "The provided admin key was invalid for this instance" },
      statusText: "",
      headers: {},
      config: { headers: {} as never }
    };
    get.mockRejectedValue(error);

    const result = await validateConvexConnectionCredentials(adminKeyConfig()).catch((err: unknown) => err);
    expect(result).toBeInstanceOf(UnauthorizedError);
    expect((result as Error).message).toContain(
      "Convex answered: The provided admin key was invalid for this instance"
    );
  });
});

describe("getConvexDeploymentUrl", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("asks Convex for the deployment's URL with the connection's token", async () => {
    get.mockResolvedValue({ data: deployment("playful-otter-123") });

    await expect(getConvexDeploymentUrl(connection, "playful-otter-123")).resolves.toBe(
      "https://playful-otter-123.convex.cloud"
    );
    expect(get).toHaveBeenCalledWith(`${BASE_URL}/v1/deployments/playful-otter-123`, { headers: HEADERS });
  });

  it("refuses a deployment without a URL", async () => {
    get.mockResolvedValue({ data: deployment("local-1", "local") });

    await expect(getConvexDeploymentUrl(connection, "local-1")).rejects.toBeInstanceOf(BadRequestError);
  });
});

describe("getConvexErrorMessage", () => {
  const axiosError = (data: unknown, status = 502) => {
    const error = new AxiosError(`Request failed with status code ${status}`);
    error.response = { status, data, statusText: "", headers: {}, config: { headers: {} as never } };
    return error;
  };

  it("uses Convex's message and ignores bodies that are not Convex errors", () => {
    expect(getConvexErrorMessage(axiosError({ code: "BadName", message: "Name is invalid" }))).toBe("Name is invalid");
    expect(getConvexErrorMessage(axiosError("<html>Bad gateway</html>"))).toBe("Request failed with status code 502");
  });

  it("explains a bare 401 or 403 instead of echoing the status line", () => {
    expect(getConvexErrorMessage(axiosError("", 401))).toBe(
      "Convex rejected the access token (401). Check that the token is valid and has not been revoked or expired."
    );
    expect(getConvexErrorMessage(axiosError(undefined, 403))).toBe(
      "The access token cannot access this Convex team or deployment (403). Check that the token's owner is a member with access to it."
    );
    expect(getConvexErrorMessage(axiosError({ message: "Token expired" }, 401))).toBe("Token expired");
  });
});
