import { vi } from "vitest";

import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { honeyTokenServiceFactory } from "./honey-token-service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const listOpenAIProjectsWithArchived = vi.fn();
vi.mock("./openai/honey-token-openai-shared-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openai/honey-token-openai-shared-fns")>()),
  getOpenAIHoneyTokenClient: () => ({
    listOrganizationProjects: (...args: unknown[]) => listOpenAIProjectsWithArchived(...args) as unknown
  })
}));

const CONNECTION_ID = "6f1c4a52-1f0e-4d8a-9a43-2b1d3c4e5f60";
const actor = { org: { id: "org-1" }, principal: { id: "user-1" } } as never;
const input = { projectId: "infisical-project-1", connectionId: CONNECTION_ID };

const buildService = (projectIdsInUse: string[]) => {
  const findOpenAIProjectIdsInUse = vi.fn().mockResolvedValue(projectIdsInUse);
  const service = honeyTokenServiceFactory({
    honeyTokenDAL: { findOpenAIProjectIdsInUse },
    secretsPermissionService: { getSecretsPermission: async () => ({ permission: { assert: vi.fn() } }) },
    connectionAccessService: {
      connectForProject: async () => ({
        id: CONNECTION_ID,
        name: "openai-admin",
        app: AppConnectionProvider.OpenAI,
        orgId: "org-1",
        projectId: null,
        credentials: { apiKey: "sk-admin-test" }
      })
    }
  } as never);
  return { service, findOpenAIProjectIdsInUse };
};

beforeEach(() => {
  listOpenAIProjectsWithArchived.mockReset();
  listOpenAIProjectsWithArchived.mockResolvedValue([
    { id: "proj_decoys", name: "Honey Tokens", status: "active" },
    { id: "proj_old", name: "Old decoys", status: "archived" },
    { id: "proj_app", name: "Production apps", status: "active" }
  ]);
});

describe("OpenAI honey token projects", () => {
  test("lists the projects honey tokens of the org use with the connection, except archived ones", async () => {
    const { service, findOpenAIProjectIdsInUse } = buildService(["proj_decoys", "proj_old", "proj_just_created"]);

    await expect(service.listOpenAIProjects(input, actor)).resolves.toEqual({
      projects: [
        { id: "proj_decoys", name: "Honey Tokens" },
        { id: "proj_just_created", name: "proj_just_created" }
      ]
    });
    expect(findOpenAIProjectIdsInUse).toHaveBeenCalledWith({ orgId: "org-1", connectionId: CONNECTION_ID });
  });

  test("looks up the projects in use by the connection's own ID, not the request's spelling of it", async () => {
    const { service, findOpenAIProjectIdsInUse } = buildService(["proj_decoys"]);

    await service.listOpenAIProjects({ ...input, connectionId: CONNECTION_ID.toUpperCase() }, actor);

    expect(findOpenAIProjectIdsInUse).toHaveBeenCalledWith({ orgId: "org-1", connectionId: CONNECTION_ID });
  });

  test("skips OpenAI when no honey token uses the connection yet", async () => {
    const { service } = buildService([]);

    await expect(service.listOpenAIProjects(input, actor)).resolves.toEqual({ projects: [] });
    expect(listOpenAIProjectsWithArchived).not.toHaveBeenCalled();
  });
});
