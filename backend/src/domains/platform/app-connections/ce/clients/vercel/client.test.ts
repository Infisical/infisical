import { AxiosError, AxiosHeaders } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TActorContext } from "@app/domains/lib/actor-context";
import { FakeActorAuditConfig } from "@app/domains/lib/actor-context/testing/fake-actor-audit-config";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { VercelConnectionMethod } from "../../models/providers/vercel/vercel-connection-enums";
import { TVercelConnection, TVercelConnectionConfig } from "../../models/providers/vercel/vercel-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { VercelClient } from "./client";
import { VercelLookups } from "./lookups";

type TGetRequest = (url: string, options?: { params?: Record<string, string | number> }) => Promise<{ data: unknown }>;

const { getMock, logErrorMock } = vi.hoisted(() => ({ getMock: vi.fn<TGetRequest>(), logErrorMock: vi.fn() }));

vi.mock("@app/lib/config/request", () => ({ request: { get: getMock } }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));
vi.mock("@app/lib/logger", () => ({ logger: { error: logErrorMock } }));

const config: TVercelConnectionConfig = {
  app: AppConnectionProvider.Vercel,
  method: VercelConnectionMethod.ApiToken,
  orgId: "org-id",
  credentials: { apiToken: "test-vercel-token" }
};

const connection: TVercelConnection = {
  ...config,
  id: "connection-id",
  name: "test-vercel-connection",
  version: 1,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  isAutoRotationEnabled: false
};
const client = new VercelClient(connection);
const project = { id: "prj_123", name: "my-project", accountId: "team_123" };
const team = { id: "team_123", name: "My Team", slug: "my-team" };
const actor: TActorContext = {
  principal: {
    type: ActorType.USER,
    id: "user-id",
    username: "test-user",
    email: null,
    authMethod: AuthMethod.EMAIL,
    isSuperAdmin: false
  },
  org: {
    id: config.orgId,
    name: "Test organization",
    rootOrgId: config.orgId,
    parentOrgId: config.orgId,
    shouldUseNewPrivilegeSystem: true,
    ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false }
  },
  audit: new FakeActorAuditConfig()
};

const vercelError = (status: number, code: string, message: string) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { error: { code, message } }
  });

beforeEach(() => {
  getMock.mockReset();
  logErrorMock.mockReset();
});

describe("VercelClient.validateCredentials", () => {
  it("accepts a project token without requiring user or team access", async () => {
    getMock.mockResolvedValueOnce({ data: { projects: [project] } });

    await expect(client.validateCredentials()).resolves.toBe(config.credentials);
    expect(getMock).toHaveBeenCalledExactlyOnceWith("https://api.vercel.com/v10/projects", {
      params: { limit: 1 },
      headers: { Authorization: `Bearer ${config.credentials.apiToken}` }
    });
  });

  it("accepts a valid token even if there are no projects yet", async () => {
    getMock.mockResolvedValueOnce({ data: { projects: [] } });

    await expect(client.validateCredentials()).resolves.toBe(config.credentials);
  });

  it.each([401, 403])("rejects invalid or unauthorized tokens without exposing the token (%s)", async (status) => {
    getMock.mockRejectedValueOnce(vercelError(status, "forbidden", `Invalid token: ${config.credentials.apiToken}`));

    const validation = client.validateCredentials();

    await expect(validation).rejects.toBeInstanceOf(RuleViolationError);
    await expect(validation).rejects.toThrow("has access to the projects");
    await expect(validation).rejects.not.toThrow(config.credentials.apiToken);
    await expect(validation).rejects.not.toThrow("https://");
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  const providerDetails = `Request failed for https://api.vercel.com/v10/projects with token ${config.credentials.apiToken}`;

  it.each([
    { reason: "a missing resource", error: vercelError(404, "unknown_error", providerDetails) },
    { reason: "a rate limit", error: vercelError(429, "rate_limited", providerDetails) },
    { reason: "a provider outage", error: vercelError(500, "internal_server_error", providerDetails) },
    { reason: "a network failure", error: new AxiosError(providerDetails, "ECONNRESET") },
    { reason: "an unexpected failure", error: new Error(providerDetails) }
  ])("reports $reason without exposing a request URL or token", async ({ error }) => {
    getMock.mockRejectedValueOnce(error);

    await expect(client.validateCredentials()).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Could not validate the Vercel API token. Try again later."
    });
    expect(getMock).toHaveBeenCalledTimes(1);
  });
});

describe("VercelClient.listProjects", () => {
  it.each([
    { format: "paginated object", data: { projects: [project], pagination: { next: null } } },
    { format: "plain array", data: [project] }
  ])("discovers the scoped project from a $format when team discovery is forbidden", async ({ data }) => {
    getMock
      .mockRejectedValueOnce(vercelError(403, "forbidden", "Team access denied"))
      .mockResolvedValueOnce({ data })
      .mockResolvedValueOnce({ data: { environments: [{ id: "env_123", slug: "staging", type: "custom" }] } })
      .mockResolvedValueOnce({ data: [{ ref: "main" }, { ref: "feature/test" }] });

    await expect(client.listProjects("my-project")).resolves.toEqual([
      {
        id: "team_123",
        name: "team_123",
        slug: "team_123",
        apps: [
          {
            id: "prj_123",
            name: "my-project",
            envs: [{ id: "env_123", slug: "staging", type: "custom" }],
            previewBranches: ["feature/test"]
          }
        ]
      }
    ]);
    expect(getMock).toHaveBeenCalledWith(
      "https://api.vercel.com/v10/projects",
      expect.objectContaining({ params: { limit: 10, search: "my-project" } })
    );
    expect(getMock).toHaveBeenCalledWith(
      "https://api.vercel.com/v9/projects/prj_123/custom-environments?teamId=team_123",
      expect.anything()
    );
    expect(getMock).toHaveBeenCalledWith(
      "https://api.vercel.com/v1/integrations/git-branches",
      expect.objectContaining({ params: { projectId: "prj_123", teamId: "team_123" } })
    );
    expect(getMock.mock.calls.some(([url]) => url === "https://api.vercel.com/v2/user")).toBe(false);
  });

  it.each([403, 404])("keeps accessible teams when personal account discovery is denied (%s)", async (status) => {
    getMock
      .mockResolvedValueOnce({ data: { teams: [team] } })
      .mockRejectedValueOnce(vercelError(status, "not_found", "User not found."))
      .mockResolvedValueOnce({ data: { projects: [project] } })
      .mockRejectedValueOnce(vercelError(403, "forbidden", "Custom environments denied"))
      .mockRejectedValueOnce(vercelError(403, "forbidden", "Git branches denied"));

    await expect(client.listProjects()).resolves.toEqual([
      { ...team, apps: [{ id: project.id, name: project.name, envs: [], previewBranches: [] }] }
    ]);
    expect(getMock).toHaveBeenCalledWith(
      "https://api.vercel.com/v10/projects",
      expect.objectContaining({ params: { teamId: team.id, limit: 10 } })
    );
  });

  it("still discovers team and personal projects with an account token", async () => {
    getMock.mockImplementation(async (url, options) => {
      if (url.endsWith("/v2/teams")) return { data: { teams: [team] } };
      if (url.endsWith("/v2/user")) {
        return { data: { user: { id: "user_123", name: "Personal", username: "personal" } } };
      }
      if (url.endsWith("/v10/projects")) {
        const owner = options?.params?.teamId;
        return { data: { projects: [{ id: `prj_${owner}`, name: `project-${owner}`, accountId: owner }] } };
      }
      if (url.includes("/custom-environments")) return { data: { environments: [] } };
      if (url.endsWith("/git-branches")) return { data: [] };
      throw new Error(`Unexpected request: ${url}`);
    });

    await expect(client.listProjects()).resolves.toEqual([
      { ...team, apps: [{ id: "prj_team_123", name: "project-team_123", envs: [], previewBranches: [] }] },
      {
        id: "user_123",
        name: "Personal",
        slug: "personal",
        apps: [{ id: "prj_user_123", name: "project-user_123", envs: [], previewBranches: [] }]
      }
    ]);
  });

  it.each([
    { format: "paginated object", data: { projects: [], pagination: { next: null } } },
    { format: "plain array", data: [] }
  ])("returns no projects for an empty $format", async ({ data }) => {
    getMock.mockRejectedValueOnce(vercelError(403, "forbidden", "Team access denied")).mockResolvedValueOnce({ data });

    await expect(client.listProjects()).resolves.toEqual([]);
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("uses project discovery if no account metadata is available", async () => {
    getMock
      .mockResolvedValueOnce({ data: { teams: [] } })
      .mockRejectedValueOnce(vercelError(404, "not_found", "User not found."))
      .mockResolvedValueOnce({ data: { projects: [project] } })
      .mockResolvedValueOnce({ data: { environments: [] } })
      .mockResolvedValueOnce({ data: [] });

    const result = await client.listProjects();

    expect(result[0].id).toBe(project.accountId);
    expect(result[0].apps[0].id).toBe(project.id);
  });

  it("follows the project cursor with the search filter and stops after a full set of results", async () => {
    const projects = Array.from({ length: 10 }, (_, index) => ({ ...project, id: `prj_${index}` }));
    getMock
      .mockRejectedValueOnce(vercelError(404, "not_found", "Teams unavailable"))
      .mockResolvedValueOnce({ data: { projects: projects.slice(0, 4), pagination: { next: 1000 } } })
      .mockResolvedValueOnce({ data: { projects: projects.slice(4), pagination: { next: 500 } } })
      .mockImplementation(async (url) => {
        if (url.includes("/custom-environments")) return { data: { environments: [] } };
        if (url.endsWith("/git-branches")) return { data: [] };
        throw new Error(`Unexpected request: ${url}`);
      });

    const result = await client.listProjects("my-project");

    expect(result).toEqual([
      {
        id: project.accountId,
        name: project.accountId,
        slug: project.accountId,
        apps: projects.map(({ id, name }) => ({ id, name, envs: [], previewBranches: [] }))
      }
    ]);
    expect(
      getMock.mock.calls.filter(([url]) => url.endsWith("/v10/projects")).map(([, options]) => options?.params)
    ).toEqual([
      { limit: 10, search: "my-project" },
      { limit: 10, search: "my-project", until: 1000 }
    ]);
  });

  it("rejects scoped projects without an owning account instead of guessing the team", async () => {
    getMock
      .mockRejectedValueOnce(vercelError(403, "forbidden", "Team access denied"))
      .mockResolvedValueOnce({ data: { projects: [{ id: project.id, name: project.name }] } });

    await expect(client.listProjects()).rejects.toThrow("Vercel did not return the owning account");
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("does not accept a forbidden team response as proof of access to projects", async () => {
    getMock
      .mockRejectedValueOnce(vercelError(403, "forbidden", "Team access denied"))
      .mockRejectedValueOnce(vercelError(401, "unauthorized", "Token expired"));

    await expect(client.listProjects()).rejects.toBeInstanceOf(RuleViolationError);
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it.each([401, 429, 500])("does not use scope fallback for other team errors (%s)", async (status) => {
    getMock.mockRejectedValueOnce(vercelError(status, "upstream_error", "Request failed"));

    await expect(client.listProjects()).rejects.toBeInstanceOf(RuleViolationError);
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  it("does not use scope fallback for network errors", async () => {
    getMock.mockRejectedValueOnce(new AxiosError("Connection reset", "ECONNRESET"));

    await expect(client.listProjects()).rejects.toBeInstanceOf(RuleViolationError);
    expect(getMock).toHaveBeenCalledTimes(1);
  });
});

describe("VercelLookups.listProjects", () => {
  const getAppConnection = vi.fn<TConnectAppConnection>();
  const service = new VercelLookups(getAppConnection as TConnectAppConnection);

  beforeEach(() => {
    getAppConnection.mockReset().mockResolvedValue(connection);
  });

  it("passes the request actor to the connection lookup and stops if the connection is unavailable", async () => {
    const error = new EntityNotFoundError({ message: "Connection not found" });
    getAppConnection.mockRejectedValueOnce(error);

    await expect(service.listProjects(connection.id, actor)).rejects.toBe(error);
    expect(getAppConnection).toHaveBeenCalledExactlyOnceWith(AppConnectionProvider.Vercel, connection.id, actor);
    expect(getMock).not.toHaveBeenCalled();
  });

  it("returns an empty list only when project discovery succeeds without any projects", async () => {
    getMock
      .mockRejectedValueOnce(vercelError(403, "forbidden", "Team access denied"))
      .mockResolvedValueOnce({ data: { projects: [], pagination: { next: null } } });

    await expect(service.listProjects(connection.id, actor)).resolves.toEqual([]);
    expect(logErrorMock).not.toHaveBeenCalled();
  });

  it.each([401, 429, 500])(
    "reports a scoped project discovery failure instead of an empty list (%s)",
    async (status) => {
      getMock
        .mockRejectedValueOnce(vercelError(403, "forbidden", "Team access denied"))
        .mockRejectedValueOnce(vercelError(status, "upstream_error", "Project discovery failed"));

      const result = service.listProjects(connection.id, actor);
      await expect(result).rejects.toBeInstanceOf(RuleViolationError);
      await expect(result).rejects.toThrow("Failed to load Vercel resources");
      expect(logErrorMock).toHaveBeenCalledTimes(1);
    }
  );

  it.each([401, 429, 500])("reports project discovery failures within an accessible team (%s)", async (status) => {
    getMock
      .mockResolvedValueOnce({ data: { teams: [team] } })
      .mockRejectedValueOnce(vercelError(404, "not_found", "User not found."))
      .mockRejectedValueOnce(vercelError(status, "upstream_error", "Project discovery failed"));

    await expect(service.listProjects(connection.id, actor)).rejects.toBeInstanceOf(RuleViolationError);
    expect(logErrorMock).toHaveBeenCalledTimes(1);
  });

  it.each([403, 404])("continues to skip teams outside the token's scope (%s)", async (status) => {
    getMock
      .mockResolvedValueOnce({ data: { teams: [team] } })
      .mockRejectedValueOnce(vercelError(404, "not_found", "User not found."))
      .mockRejectedValueOnce(vercelError(status, "forbidden", "Project access denied"));

    await expect(service.listProjects(connection.id, actor)).resolves.toEqual([]);
    expect(logErrorMock).not.toHaveBeenCalled();
  });

  it("reports unexpected failures without exposing provider details", async () => {
    getMock.mockRejectedValueOnce(new Error(`Provider details containing ${config.credentials.apiToken}`));

    await expect(service.listProjects(connection.id, actor)).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Could not load Vercel projects. Try again later."
    });
    expect(logErrorMock).toHaveBeenCalledTimes(1);
  });

  it("does not expose request URLs or provider details when loading projects fails", async () => {
    getMock.mockRejectedValueOnce(
      new AxiosError(`Request failed for https://api.vercel.com/v2/teams?token=${config.credentials.apiToken}`)
    );

    const result = service.listProjects(connection.id, actor);

    await expect(result).rejects.toThrow("Failed to load Vercel resources");
    await expect(result).rejects.not.toThrow("https://");
    await expect(result).rejects.not.toThrow(config.credentials.apiToken);
  });
});

describe("VercelClient.listTeams", () => {
  it("uses the next cursor as until when fetching the next page", async () => {
    getMock
      .mockResolvedValueOnce({ data: { teams: [team], pagination: { next: 1000 } } })
      .mockResolvedValueOnce({ data: { teams: [{ ...team, id: "team_456" }], pagination: { next: null } } })
      .mockResolvedValueOnce({ data: {} });

    await expect(client.listTeams()).resolves.toHaveLength(2);
    expect(getMock).toHaveBeenNthCalledWith(
      2,
      "https://api.vercel.com/v2/teams",
      expect.objectContaining({ params: { limit: 100, until: 1000 } })
    );
  });

  it("stops instead of looping forever if Vercel keeps returning a cursor", async () => {
    getMock.mockResolvedValue({ data: { teams: [], pagination: { next: 1000 } } });

    const result = client.listTeams();

    await expect(result).rejects.toThrow("Vercel returned too many pages");
    await expect(result).rejects.not.toThrow("https://");
    expect(getMock).toHaveBeenCalledTimes(100);
  });
});
