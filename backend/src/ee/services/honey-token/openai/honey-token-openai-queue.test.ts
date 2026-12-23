import { AxiosError } from "axios";
import { vi } from "vitest";

import { OpenAIRequestError } from "@app/domains/platform/app-connections/ce/module";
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
  getOpenAIProjectApiKey: (...args: unknown[]) => getOpenAIProjectApiKey(...args) as unknown,
  lockDownOpenAIProject: (...args: unknown[]) => lockDownOpenAIProject(...args) as unknown
}));

const checkOpenAIHoneyTokenProject = vi.fn();
const client = { listApiKeys: (...args: unknown[]) => listOpenAIProjectApiKeys(...args) as unknown };
vi.mock("./honey-token-openai-shared-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./honey-token-openai-shared-fns")>()),
  getOpenAIHoneyTokenClient: () => client,
  checkOpenAIHoneyTokenProject: (...args: unknown[]) => checkOpenAIHoneyTokenProject(...args) as unknown
}));

let storedConnection: { app: string; orgId: string; credentials: { apiKey: string } } | undefined;
const revealConnection = vi.fn(async () => storedConnection);
const connectionAccessService = {
  findById: async () => (storedConnection ? { orgId: storedConnection.orgId } : undefined),
  reveal: revealConnection
};

const ORG_ID = "org-1";
const PROJECT_ID = "proj_decoys";
const CONNECTION_ID = "6f1c4a52-1f0e-4d8a-9a43-2b1d3c4e5f60";

const honeyToken = (id: string, keyId: string) => ({
  id,
  name: `decoy-${id}`,
  type: HoneyTokenType.OpenAI,
  status: HoneyTokenStatus.Active,
  orgId: ORG_ID,
  projectId: "infisical-project-1",
  folderId: "folder-1",
  tokenIdentifier: keyId,
  config: { managedBy: HoneyTokenManagedBy.Organization, connectionId: CONNECTION_ID, openaiProjectId: PROJECT_ID }
});

const buildQueue = (honeyTokens: ReturnType<typeof honeyToken>[]) => {
  let worker: ((job: { name: string; data: unknown }) => Promise<void>) | undefined;
  let cronHandler: (() => Promise<void>) | undefined;
  const queued: unknown[][] = [];
  const recordTrigger = vi.fn().mockResolvedValue({ triggered: true });
  const markUnavailable = vi.fn().mockResolvedValue([]);
  const setLastCheckError = vi.fn().mockResolvedValue(undefined);
  const findPollableOpenAITokens = vi.fn().mockResolvedValue(honeyTokens);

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
      findPollableOpenAITokens,
      findPollableOpenAIProjects: async () => [
        { orgId: ORG_ID, connectionId: CONNECTION_ID, openaiProjectId: PROJECT_ID },
        { orgId: ORG_ID, connectionId: null, openaiProjectId: null }
      ],
      setLastCheckError,
      markUnavailable
    },
    connectionAccessService,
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
    setLastCheckError,
    findPollableOpenAITokens
  };
};

beforeEach(() => {
  listOpenAIProjectApiKeys.mockReset();
  getOpenAIProjectApiKey.mockReset();
  lockDownOpenAIProject.mockReset();
  lockDownOpenAIProject.mockResolvedValue({ updatedCount: 165, notUpdatable: [] });
  checkOpenAIHoneyTokenProject.mockReset();
  checkOpenAIHoneyTokenProject.mockResolvedValue({ healthy: true });
  revealConnection.mockClear();
  storedConnection = { app: "openai", orgId: ORG_ID, credentials: { apiKey: "sk-admin-test" } };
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
    expect(harness.setLastCheckError).toHaveBeenCalledWith(["tok-a"], null);
    expect(lockDownOpenAIProject).toHaveBeenCalledWith(client, PROJECT_ID);
  });

  test("leaves unused keys alone", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([{ id: "key_a", last_used_at: null }]);
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);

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
    expect(harness.setLastCheckError).toHaveBeenCalledWith(["tok-new"], null);
  });

  test("loads only the tokens created with the polled connection and project", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([]);
    const harness = buildQueue([]);

    await harness.poll();

    expect(harness.findPollableOpenAITokens).toHaveBeenCalledWith({
      orgId: ORG_ID,
      connectionId: CONNECTION_ID,
      openaiProjectId: PROJECT_ID
    });
    expect(listOpenAIProjectApiKeys).not.toHaveBeenCalled();
  });

  test("a poll that fails records why on its tokens before failing the job", async () => {
    listOpenAIProjectApiKeys.mockRejectedValue(new OpenAIRequestError(new AxiosError("timeout of 30000ms exceeded")));
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);

    await expect(harness.poll()).rejects.toThrow("timeout");

    expect(harness.setLastCheckError).toHaveBeenCalledWith(
      ["tok-a"],
      "Infisical could not check this honey token in OpenAI: timeout of 30000ms exceeded"
    );
  });

  test("a poll that fails after a token triggered leaves that token's check result alone", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([
      { id: "key_a", last_used_at: 1797260940 },
      { id: "key_b", last_used_at: null }
    ]);
    const harness = buildQueue([honeyToken("tok-a", "key_a"), honeyToken("tok-b", "key_b")]);
    harness.setLastCheckError.mockRejectedValueOnce(new Error("db down"));

    await expect(harness.poll()).rejects.toThrow("db down");

    expect(harness.setLastCheckError).toHaveBeenLastCalledWith(["tok-b"], expect.stringContaining("unexpected error"));
  });

  test("a trigger that fails after its commit leaves no check error on the token", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([{ id: "key_a", last_used_at: 1797260940 }]);
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);
    harness.recordTrigger.mockRejectedValueOnce(new Error("audit log down"));

    await expect(harness.poll()).rejects.toThrow("audit log down");

    expect(harness.setLastCheckError).toHaveBeenCalledWith([], expect.any(String));
    expect(harness.setLastCheckError).not.toHaveBeenCalledWith(expect.arrayContaining(["tok-a"]), expect.anything());
  });

  test("a failed lockdown still detects a used key and records why on the tokens it still polls", async () => {
    listOpenAIProjectApiKeys.mockResolvedValue([
      { id: "key_a", last_used_at: 1797260940 },
      { id: "key_b", last_used_at: null }
    ]);
    lockDownOpenAIProject.mockRejectedValue(new OpenAIRequestError(new AxiosError("Insufficient permissions")));
    const harness = buildQueue([honeyToken("tok-a", "key_a"), honeyToken("tok-b", "key_b")]);

    await expect(harness.poll()).resolves.toBeUndefined();

    expect(harness.recordTrigger).toHaveBeenCalledTimes(1);
    expect(harness.setLastCheckError).toHaveBeenLastCalledWith(
      ["tok-b"],
      expect.stringContaining(
        "could not set the rate limits of the OpenAI project 'proj_decoys' to 0: Insufficient permissions"
      )
    );
  });

  test("an unexpected poll failure records a generic reason, not the internal error", async () => {
    listOpenAIProjectApiKeys.mockRejectedValue(new Error("relation does not exist"));
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);

    await expect(harness.poll()).rejects.toThrow("relation does not exist");

    expect(harness.setLastCheckError).toHaveBeenCalledWith(["tok-a"], expect.stringContaining("unexpected error"));
  });

  test("an archived project marks its tokens unavailable", async () => {
    checkOpenAIHoneyTokenProject.mockResolvedValue({ healthy: false, archived: true, reason: "archived" });
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);

    await harness.poll();

    expect(harness.markUnavailable).toHaveBeenCalledWith(["tok-a"], "archived");
    expect(lockDownOpenAIProject).not.toHaveBeenCalled();
    expect(listOpenAIProjectApiKeys).not.toHaveBeenCalled();
  });

  test("a rejected admin key is recorded on the tokens without changing their status", async () => {
    checkOpenAIHoneyTokenProject.mockResolvedValue({ healthy: false, archived: false, reason: "key rejected" });
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);

    await harness.poll();

    expect(harness.setLastCheckError).toHaveBeenCalledWith(["tok-a"], "key rejected");
    expect(harness.markUnavailable).not.toHaveBeenCalled();
  });

  test("a connection from another organization is never used", async () => {
    storedConnection = { app: "openai", orgId: "org-2", credentials: { apiKey: "sk-admin-other" } };
    const harness = buildQueue([honeyToken("tok-a", "key_a")]);

    await harness.poll();

    expect(revealConnection).not.toHaveBeenCalled();
    expect(checkOpenAIHoneyTokenProject).not.toHaveBeenCalled();
    expect(harness.setLastCheckError).toHaveBeenCalledWith(["tok-a"], expect.stringContaining("no longer exists"));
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

    expect(lockDownOpenAIProject).toHaveBeenCalledWith(client, PROJECT_ID);
    expect(listOpenAIProjectApiKeys).not.toHaveBeenCalled();
  });

  test("skips a project whose connection now belongs to another organization", async () => {
    storedConnection = { app: "openai", orgId: "org-2", credentials: { apiKey: "x" } };
    const harness = buildQueue([]);

    await harness.lockDown();

    expect(revealConnection).not.toHaveBeenCalled();
    expect(lockDownOpenAIProject).not.toHaveBeenCalled();
  });
});
