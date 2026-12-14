import { vi } from "vitest";

import { QueueJobs, QueueName } from "@app/queue";

import { HoneyTokenManagedBy, HoneyTokenStatus, HoneyTokenType } from "../honey-token-enums";
import { honeyTokenOpenAIQueueFactory } from "./honey-token-openai-queue";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ isDevelopmentMode: false }) }));

const listOpenAIProjectApiKeys = vi.fn();
const getOpenAIProjectApiKey = vi.fn();
const lockDownOpenAIProject = vi.fn();
vi.mock("./honey-token-openai-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./honey-token-openai-fns")>()),
  listOpenAIProjectApiKeys: (...args: unknown[]) => listOpenAIProjectApiKeys(...args) as unknown,
  getOpenAIProjectApiKey: (...args: unknown[]) => getOpenAIProjectApiKey(...args) as unknown,
  lockDownOpenAIProject: (...args: unknown[]) => lockDownOpenAIProject(...args) as unknown
}));

const checkOpenAIHoneyTokenProject = vi.fn();
const loadOpenAIHoneyTokenConnection = vi.fn();
vi.mock("./honey-token-openai-config-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./honey-token-openai-config-fns")>()),
  checkOpenAIHoneyTokenProject: (...args: unknown[]) => checkOpenAIHoneyTokenProject(...args) as unknown,
  loadOpenAIHoneyTokenConnection: (...args: unknown[]) => loadOpenAIHoneyTokenConnection(...args) as unknown
}));

const ORG_ID = "org-1";
const PROJECT_ID = "proj_decoys";
const CONNECTION_ID = "6f1c4a52-1f0e-4d8a-9a43-2b1d3c4e5f60";
const OTHER_CONNECTION_ID = "0b6e1d2c-3f4a-4b5c-8d9e-0f1a2b3c4d5e";

const honeyToken = (
  id: string,
  keyId: string,
  { status = HoneyTokenStatus.Active, connectionId = CONNECTION_ID, projectId = PROJECT_ID } = {}
) => ({
  id,
  name: `decoy-${id}`,
  type: HoneyTokenType.OpenAI,
  status,
  orgId: ORG_ID,
  projectId: "infisical-project-1",
  folderId: "folder-1",
  tokenIdentifier: keyId,
  config: { managedBy: HoneyTokenManagedBy.Organization, connectionId, openaiProjectId: projectId }
});

const buildQueue = (honeyTokens: ReturnType<typeof honeyToken>[]) => {
  let worker: ((job: { name: string; data: unknown }) => Promise<void>) | undefined;
  let cronHandler: (() => Promise<void>) | undefined;
  const queued: unknown[][] = [];
  const recordTrigger = vi.fn().mockResolvedValue({ triggered: true });
  const markUnavailable = vi.fn().mockResolvedValue([]);
  const recordCheck = vi.fn().mockResolvedValue(undefined);

  const queue = honeyTokenOpenAIQueueFactory({
    queueService: {
      start: (_name: string, fn: typeof worker) => {
        worker = fn;
      },
      queue: async (...args: unknown[]) => {
        queued.push(args);
      }
    },
    cronJob: {
      register: ({ handler }: { handler: () => Promise<void> }) => {
        cronHandler = handler;
      }
    },
    honeyTokenDAL: {
      findPollableByOrgAndType: async () => honeyTokens,
      findPollableOpenAIProjects: async () => [
        { orgId: ORG_ID, connectionId: CONNECTION_ID, openaiProjectId: PROJECT_ID },
        { orgId: ORG_ID, connectionId: null, openaiProjectId: null }
      ],
      recordCheck,
      markUnavailable
    },
    appConnectionDAL: { findById: async () => null },
    kmsDataKeyService: {},
    honeyTokenService: { recordTrigger }
  } as never);
  queue.init();

  return {
    poll: () =>
      worker?.({
        name: QueueJobs.HoneyTokenOpenAIPoll,
        data: { orgId: ORG_ID, connectionId: CONNECTION_ID, projectId: PROJECT_ID }
      }),
    lockDown: () =>
      worker?.({
        name: QueueJobs.HoneyTokenOpenAILockdown,
        data: { orgId: ORG_ID, connectionId: CONNECTION_ID, projectId: PROJECT_ID }
      }),
    tick: () => cronHandler?.(),
    queued,
    recordTrigger,
    markUnavailable,
    recordCheck
  };
};

beforeEach(() => {
  listOpenAIProjectApiKeys.mockReset();
  getOpenAIProjectApiKey.mockReset();
  lockDownOpenAIProject.mockReset();
  lockDownOpenAIProject.mockResolvedValue({ updatedCount: 165, notUpdatable: [] });
  checkOpenAIHoneyTokenProject.mockReset();
  checkOpenAIHoneyTokenProject.mockResolvedValue({ healthy: true });
  loadOpenAIHoneyTokenConnection.mockReset();
  loadOpenAIHoneyTokenConnection.mockResolvedValue({
    app: "openai",
    orgId: ORG_ID,
    credentials: { apiKey: "sk-admin-test" }
  });
});

describe("OpenAI honey token poll", () => {
  test("records the first use of an active token's key, once per key", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([{ id: "key_a", last_used_at: 1797260940 }]);
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);

    await harness.poll();

    expect(harness.recordTrigger).toHaveBeenCalledTimes(1);
    expect(harness.recordTrigger.mock.calls[0][0]).toMatchObject({
      honeyToken: { id: "tok-a" },
      signal: {
        eventTime: new Date(1797260940 * 1000).toISOString(),
        sourceIp: null,
        region: null
      }
    });
    expect(harness.recordCheck).toHaveBeenCalledWith(["tok-a"], null);
  });

  test("leaves unused keys and already triggered tokens alone", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([
      { id: "key_a", last_used_at: null },
      { id: "key_b", last_used_at: 1797260940 }
    ]);
    const harness = buildQueue([
      honeyToken("tok-a", "key_a"),
      honeyToken("tok-b", "key_b", { status: HoneyTokenStatus.Triggered })
    ]);

    await harness.poll();

    expect(harness.recordTrigger).not.toHaveBeenCalled();
  });

  test("confirms a key missing from the list before marking its token unavailable", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([]);
    getOpenAIProjectApiKey.mockImplementation(async (_key: string, _project: string, keyId: string) =>
      keyId === "key_new" ? { id: "key_new", last_used_at: null } : null
    );
    const harness = buildQueue([honeyToken("tok-new", "key_new"), honeyToken("tok-gone", "key_gone")]);

    await harness.poll();

    expect(harness.markUnavailable).toHaveBeenCalledWith(["tok-gone"], expect.stringContaining("no longer exists"));
    expect(harness.recordCheck).toHaveBeenCalledWith(["tok-new"], null);
  });

  test("only checks tokens created with the polled connection and project", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([{ id: "key_a", last_used_at: 1797260940 }]);
    const harness = buildQueue([
      honeyToken("tok-other-connection", "key_a", { connectionId: OTHER_CONNECTION_ID }),
      honeyToken("tok-other-project", "key_a", { projectId: "proj_other" })
    ]);

    await harness.poll();

    expect(listOpenAIProjectApiKeys).not.toHaveBeenCalled();
    expect(harness.recordTrigger).not.toHaveBeenCalled();
  });

  test("an archived project marks its tokens unavailable", async () => {
    checkOpenAIHoneyTokenProject.mockResolvedValue({ healthy: false, projectGone: true, reason: "archived" });
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);

    await harness.poll();

    expect(harness.markUnavailable).toHaveBeenCalledWith(["tok-a"], "archived");
    expect(listOpenAIProjectApiKeys).not.toHaveBeenCalled();
  });

  test("a rejected admin key is recorded on the tokens without changing their status", async () => {
    checkOpenAIHoneyTokenProject.mockResolvedValue({ healthy: false, projectGone: false, reason: "key rejected" });
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);

    await harness.poll();

    expect(harness.recordCheck).toHaveBeenCalledWith(["tok-a"], "key rejected");
    expect(harness.markUnavailable).not.toHaveBeenCalled();
  });

  test("a connection from another organization is never used", async () => {
    loadOpenAIHoneyTokenConnection.mockResolvedValue({
      app: "openai",
      orgId: "org-2",
      credentials: { apiKey: "sk-admin-other" }
    });
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);

    await harness.poll();

    expect(checkOpenAIHoneyTokenProject).not.toHaveBeenCalled();
    expect(harness.recordCheck).toHaveBeenCalledWith(["tok-a"], expect.stringContaining("no longer exists"));
  });

  test("the cron tick queues one poll per connection and project", async () => {
    const harness = buildQueue([]);

    await harness.tick();

    expect(harness.queued).toEqual([
      [
        QueueName.HoneyTokenOpenAI,
        QueueJobs.HoneyTokenOpenAIPoll,
        { orgId: ORG_ID, connectionId: CONNECTION_ID, projectId: PROJECT_ID },
        expect.objectContaining({ jobId: `honey-token-openai-poll-${CONNECTION_ID}-${PROJECT_ID}` })
      ]
    ]);
  });
});

describe("OpenAI honey token project lockdown", () => {
  test("sets the project's rate limits with the connection's admin key, without polling", async () => {
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);

    await harness.lockDown();

    expect(lockDownOpenAIProject).toHaveBeenCalledWith("sk-admin-test", PROJECT_ID);
    expect(listOpenAIProjectApiKeys).not.toHaveBeenCalled();
  });

  test("skips a project whose connection now belongs to another organization", async () => {
    loadOpenAIHoneyTokenConnection.mockResolvedValue({ app: "openai", orgId: "org-2", credentials: { apiKey: "x" } });
    const harness = buildQueue([]);

    await harness.lockDown();

    expect(lockDownOpenAIProject).not.toHaveBeenCalled();
  });
});
