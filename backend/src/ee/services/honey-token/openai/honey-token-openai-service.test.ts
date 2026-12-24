import { AxiosError, AxiosHeaders } from "axios";
import { vi } from "vitest";

import { OpenAIRequestError } from "@app/domains/platform/app-connections/ce/module";
import { QueueJobs, QueueName } from "@app/queue";

import { HoneyTokenManagedBy } from "../honey-token-enums";
import { honeyTokenOpenAIProviderHooksFactory } from "./honey-token-openai-service";
import { OpenAIHoneyTokenCreateConfigSchema } from "./honey-token-openai-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const listOpenAIProjectApiKeys = vi.fn();
const createOpenAIHoneyTokenServiceAccount = vi.fn();
const createOpenAIProject = vi.fn();
vi.mock("./honey-token-openai-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./honey-token-openai-fns")>()),
  createOpenAIHoneyTokenServiceAccount: (...args: unknown[]) => createOpenAIHoneyTokenServiceAccount(...args) as unknown
}));

const client = {
  createProject: (...args: unknown[]) => createOpenAIProject(...args) as unknown,
  listApiKeys: (...args: unknown[]) => listOpenAIProjectApiKeys(...args) as unknown
};
vi.mock("./honey-token-openai-shared-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./honey-token-openai-shared-fns")>()),
  getOpenAIHoneyTokenClient: () => client
}));

const CONNECTION_ID = "6f1c4a52-1f0e-4d8a-9a43-2b1d3c4e5f60";
const PROJECT_ID = "proj_decoys";
const appConnection = { id: CONNECTION_ID, app: "openai", orgId: "org-1", credentials: { apiKey: "sk-admin-test" } };
const target = { managedBy: HoneyTokenManagedBy.Organization, appConnection } as never;
const config = { connectionId: CONNECTION_ID, openaiProjectId: PROJECT_ID };

const queue = vi.fn();
const isOpenAIProjectInUse = vi.fn();
const hooks = honeyTokenOpenAIProviderHooksFactory({
  queueService: { queue },
  honeyTokenDAL: { isOpenAIProjectInUse }
} as never);

beforeEach(() => {
  listOpenAIProjectApiKeys.mockReset();
  createOpenAIHoneyTokenServiceAccount.mockReset();
  queue.mockReset();
  queue.mockResolvedValue(undefined);
  createOpenAIProject.mockReset();
  createOpenAIProject.mockResolvedValue({ id: "proj_new", name: "Honey Tokens" });
  isOpenAIProjectInUse.mockReset();
  isOpenAIProjectInUse.mockResolvedValue(true);
  createOpenAIHoneyTokenServiceAccount.mockResolvedValue({
    apiKey: "sk-svcacct-decoy",
    keyId: "key_decoy",
    serviceAccountId: "user-sa"
  });
});

describe("OpenAI honey token create", () => {
  test("the create config needs the connection and exactly one project choice, and refuses an Infisical-managed token", () => {
    const requestConfig = { connectionId: CONNECTION_ID, openaiProjectId: PROJECT_ID };

    expect(OpenAIHoneyTokenCreateConfigSchema.parse(requestConfig)).toEqual({
      ...requestConfig,
      managedBy: HoneyTokenManagedBy.Organization
    });
    expect(OpenAIHoneyTokenCreateConfigSchema.safeParse({ connectionId: CONNECTION_ID }).success).toBe(false);
    expect(
      OpenAIHoneyTokenCreateConfigSchema.safeParse({ ...requestConfig, newOpenAIProjectName: "Honey Tokens" }).success
    ).toBe(false);
    expect(
      OpenAIHoneyTokenCreateConfigSchema.safeParse({ ...requestConfig, managedBy: HoneyTokenManagedBy.Instance })
        .success
    ).toBe(false);
  });

  test("accepts an existing project another honey token of the org uses with the connection", async () => {
    const getAppConnection = vi.fn().mockResolvedValue(appConnection);

    const prepared = await hooks.prepareCreate({
      config: { managedBy: HoneyTokenManagedBy.Organization, connectionId: CONNECTION_ID, openaiProjectId: PROJECT_ID },
      orgId: "org-1",
      getAppConnection
    });

    expect(getAppConnection).toHaveBeenCalledWith(CONNECTION_ID);
    expect(isOpenAIProjectInUse).toHaveBeenCalledWith({
      orgId: "org-1",
      connectionId: CONNECTION_ID,
      openaiProjectId: PROJECT_ID
    });
    expect(prepared.pendingConfig).toEqual({ connectionId: CONNECTION_ID, openaiProjectId: PROJECT_ID });
  });

  test("checks and stores the connection's own ID, not the request's spelling of it", async () => {
    isOpenAIProjectInUse.mockResolvedValue(true);

    const prepared = await hooks.prepareCreate({
      config: {
        managedBy: HoneyTokenManagedBy.Organization,
        connectionId: CONNECTION_ID.toUpperCase(),
        openaiProjectId: PROJECT_ID
      },
      orgId: "org-1",
      getAppConnection: vi.fn().mockResolvedValue(appConnection)
    });

    expect(isOpenAIProjectInUse).toHaveBeenCalledWith(expect.objectContaining({ connectionId: CONNECTION_ID }));
    expect(prepared.pendingConfig).toEqual({ connectionId: CONNECTION_ID, openaiProjectId: PROJECT_ID });
  });

  test("refuses an existing project no honey token of the org uses, whatever it is called in OpenAI", async () => {
    isOpenAIProjectInUse.mockResolvedValue(false);

    await expect(
      hooks.prepareCreate({
        config: {
          managedBy: HoneyTokenManagedBy.Organization,
          connectionId: CONNECTION_ID,
          openaiProjectId: PROJECT_ID
        },
        orgId: "org-1",
        getAppConnection: vi.fn().mockResolvedValue(appConnection)
      })
    ).rejects.toThrow("isn't used by any honey token");
  });

  test("creates a new project only when the credentials are created, then puts the key in it", async () => {
    const prepared = await hooks.prepareCreate({
      config: {
        managedBy: HoneyTokenManagedBy.Organization,
        connectionId: CONNECTION_ID,
        newOpenAIProjectName: "Honey Tokens"
      },
      orgId: "org-1",
      getAppConnection: vi.fn().mockResolvedValue(appConnection)
    });
    expect(createOpenAIProject).not.toHaveBeenCalled();

    await expect(hooks.createCredentials(target, prepared.pendingConfig)).resolves.toMatchObject({
      tokenIdentifier: "key_decoy",
      providerConfig: { connectionId: CONNECTION_ID, openaiProjectId: "proj_new" }
    });
    expect(createOpenAIProject).toHaveBeenCalledWith("Honey Tokens");
    expect(listOpenAIProjectApiKeys).not.toHaveBeenCalled();
    expect(createOpenAIHoneyTokenServiceAccount).toHaveBeenCalledWith(client, "proj_new");
  });

  test("refuses a project that holds keys honey tokens did not create, before changing it", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([
      {
        id: "key_app",
        last_used_at: 1,
        owner: { type: "service_account", service_account: { id: "sa", name: "backend" } }
      },
      { id: "key_user", last_used_at: null, owner: { type: "user" } }
    ]);

    await expect(hooks.createCredentials(target, config)).rejects.toThrow(
      "2 API keys that honey tokens did not create"
    );
    expect(createOpenAIHoneyTokenServiceAccount).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
  });

  test("creates the key without waiting for the lockdown, then queues it", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([
      {
        id: "key_previous",
        last_used_at: null,
        owner: { type: "service_account", service_account: { id: "sa", name: "inf-ht-0011223344556677" } }
      }
    ]);

    await expect(hooks.createCredentials(target, config)).resolves.toEqual({
      credentials: { apiKey: "sk-svcacct-decoy", keyId: "key_decoy", serviceAccountId: "user-sa" },
      tokenIdentifier: "key_decoy",
      providerConfig: { connectionId: CONNECTION_ID, openaiProjectId: PROJECT_ID }
    });
    expect(createOpenAIHoneyTokenServiceAccount).toHaveBeenCalledWith(client, PROJECT_ID);
    expect(queue).toHaveBeenCalledWith(
      QueueName.HoneyTokenOpenAI,
      QueueJobs.HoneyTokenOpenAILockdown,
      { orgId: "org-1", connectionId: CONNECTION_ID, projectId: PROJECT_ID },
      expect.objectContaining({ jobId: `honey-token-openai-lockdown-${PROJECT_ID}` })
    );
  });

  test("still returns the key when the lockdown can't be queued, so it isn't left behind", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([]);
    queue.mockRejectedValue(new Error("Redis is unavailable"));

    await expect(hooks.createCredentials(target, config)).resolves.toMatchObject({ tokenIdentifier: "key_decoy" });
  });

  test("refuses an archived project before creating a key", async () => {
    listOpenAIProjectApiKeys.mockRejectedValue(
      new OpenAIRequestError(
        new AxiosError("archived", "400", undefined, undefined, {
          status: 400,
          statusText: "",
          headers: {},
          config: { headers: new AxiosHeaders() },
          data: { error: { message: "Project is archived", code: "project_archived" } }
        })
      )
    );

    await expect(hooks.createCredentials(target, config)).rejects.toThrow("is archived");
    expect(createOpenAIHoneyTokenServiceAccount).not.toHaveBeenCalled();
  });
});
