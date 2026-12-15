import { vi } from "vitest";

import { QueueJobs, QueueName } from "@app/queue";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";

import { honeyTokenServiceFactory } from "./honey-token-service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const createOpenAIProject = vi.fn();
const listOpenAIHoneyTokenProjects = vi.fn();
vi.mock("./openai/honey-token-openai-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openai/honey-token-openai-fns")>()),
  listOpenAIHoneyTokenProjects: (...args: unknown[]) => listOpenAIHoneyTokenProjects(...args) as unknown,
  createOpenAIProject: (...args: unknown[]) => createOpenAIProject(...args) as unknown
}));

const CONNECTION_ID = "6f1c4a52-1f0e-4d8a-9a43-2b1d3c4e5f60";
const input = {
  projectId: "infisical-project-1",
  environment: "prod",
  secretPath: "/",
  connectionId: CONNECTION_ID,
  name: "decoys"
};
const actor = { org: { id: "org-1" }, principal: { id: "user-1" } } as never;

const buildService = ({ hasHoneyTokens = true, projectScoped = false } = {}) => {
  const assert = vi.fn();
  const queue = vi.fn().mockResolvedValue(undefined);
  const service = honeyTokenServiceFactory({
    queueService: { queue },
    secretsPermissionService: { getSecretsPermission: async () => ({ permission: { assert } }) },
    licenseService: { getPlan: async () => ({ has: () => hasHoneyTokens }) },
    appConnectionService: {
      validateAppConnectionUsageById: async () => ({
        id: CONNECTION_ID,
        name: "openai-admin",
        app: AppConnection.OpenAI,
        orgId: "org-1",
        projectId: projectScoped ? "infisical-project-1" : null,
        credentials: { apiKey: "sk-admin-test" }
      })
    }
  } as never);
  return { service, assert, queue };
};

beforeEach(() => {
  createOpenAIProject.mockReset();
  createOpenAIProject.mockResolvedValue({ id: "proj_new", name: "[infisical-honey-tokens] decoys" });
});

describe("OpenAI honey token project create", () => {
  test("creates the project and queues its lockdown, checking create access where the token will go", async () => {
    const { service, assert, queue } = buildService();

    await expect(service.createOpenAIProject(input, actor)).resolves.toEqual({
      project: { id: "proj_new", name: "[infisical-honey-tokens] decoys" },
      connection: { id: CONNECTION_ID, name: "openai-admin" }
    });
    expect(assert).toHaveBeenCalledWith(expect.objectContaining({ fields: { environment: "prod", secretPath: "/" } }));
    expect(createOpenAIProject).toHaveBeenCalledWith("sk-admin-test", "[infisical-honey-tokens] decoys");
    expect(queue).toHaveBeenCalledWith(
      QueueName.HoneyTokenOpenAI,
      QueueJobs.HoneyTokenOpenAILockdown,
      { orgId: "org-1", connectionId: CONNECTION_ID, projectId: "proj_new" },
      expect.objectContaining({ jobId: "honey-token-openai-lockdown-proj_new" })
    );
  });

  test("creates nothing without the honey tokens plan or with a project-level connection", async () => {
    const { service: unlicensed, queue } = buildService({ hasHoneyTokens: false });
    await expect(unlicensed.createOpenAIProject(input, actor)).rejects.toThrow("plan restriction");
    await expect(buildService({ projectScoped: true }).service.createOpenAIProject(input, actor)).rejects.toThrow(
      "organization-level"
    );
    expect(createOpenAIProject).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
  });

  test("returns the created project even when its lockdown can't be queued", async () => {
    const { service, queue } = buildService();
    queue.mockRejectedValue(new Error("redis unavailable"));

    await expect(service.createOpenAIProject(input, actor)).resolves.toMatchObject({
      project: { id: "proj_new" }
    });
  });

  test("lists the connection's honey token projects", async () => {
    const { service } = buildService();
    listOpenAIHoneyTokenProjects.mockResolvedValue([{ id: "proj_new", name: "[infisical-honey-tokens] decoys" }]);

    await expect(
      service.listOpenAIProjects({ projectId: "infisical-project-1", connectionId: CONNECTION_ID }, actor)
    ).resolves.toEqual({ projects: [{ id: "proj_new", name: "[infisical-honey-tokens] decoys" }] });
    expect(listOpenAIHoneyTokenProjects).toHaveBeenCalledWith("sk-admin-test");
  });
});
