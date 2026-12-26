import { AxiosError, AxiosResponse } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TKeyStoreFactory } from "@app/keystore/keystore";

import { SecretSyncError } from "../secret-sync-errors";
import { TSecretSyncPayload } from "../secret-sync-payload";
import { CloudflareWorkersSyncScope, CloudflareWorkersVariableType } from "./cloudflare-workers-constants";
import { CloudflareWorkersSyncFns } from "./cloudflare-workers-fns";
import { CreateCloudflareWorkersSyncSchema } from "./cloudflare-workers-schemas";
import { TCloudflareWorkersSyncWithCredentials } from "./cloudflare-workers-types";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const { get, safeGet, patch, del } = vi.hoisted(() => ({
  get: vi.fn(),
  safeGet: vi.fn(),
  patch: vi.fn(),
  del: vi.fn()
}));
vi.mock("@app/lib/validator", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  safeRequest: { get: safeGet }
}));
vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  request: { get, patch, delete: del }
}));

const TRIGGER_ID = "7a3f1c52-0d4e-4b8a-9f61-2c5e8d9b1a04";
const ACCOUNT_URL = "https://api.cloudflare.com/client/v4/accounts/account-id";
const VARIABLES_URL = `https://api.cloudflare.com/client/v4/accounts/account-id/builds/triggers/${TRIGGER_ID}/environment_variables`;

const buildSync = (
  variableType: CloudflareWorkersVariableType = CloudflareWorkersVariableType.Secret,
  syncOptions: Record<string, unknown> = {}
) =>
  ({
    destination: "cloudflare-workers",
    destinationConfig: {
      scriptId: "my-worker",
      scope: CloudflareWorkersSyncScope.Build,
      triggerId: TRIGGER_ID,
      variableType
    },
    environment: { slug: "prod" },
    syncOptions: { disableSecretDeletion: false, ...syncOptions },
    connection: { credentials: { apiToken: "token", accountId: "account-id" } }
  }) as unknown as TCloudflareWorkersSyncWithCredentials;

const payloadOf = (secrets: Record<string, string>) =>
  ({
    flatten: () => Object.fromEntries(Object.entries(secrets).map(([key, value]) => [key, { value }]))
  }) as unknown as TSecretSyncPayload;

const syncSecrets = (secretSync: TCloudflareWorkersSyncWithCredentials, payload: TSecretSyncPayload) =>
  CloudflareWorkersSyncFns.syncSecrets(secretSync, payload, {
    keyStore: { acquireLock: vi.fn() } as unknown as Pick<TKeyStoreFactory, "acquireLock">
  });

const stubTrigger = (variables: Record<string, { is_secret: boolean; value: string | null }>) =>
  get.mockResolvedValue({ data: { result: variables } });

const stubWorkerTriggers = (triggerIds: string[]) =>
  safeGet.mockImplementation(async (url: string) => {
    if (url === `${ACCOUNT_URL}/workers/scripts`) return { data: { result: [{ id: "my-worker", tag: "worker-tag" }] } };
    if (url === `${ACCOUNT_URL}/builds/workers/worker-tag/triggers`)
      return { data: { result: triggerIds.map((id) => ({ trigger_uuid: id, trigger_name: id })) } };
    throw new Error(`unexpected GET ${url}`);
  });

const httpError = (status: number) =>
  new AxiosError(`Request failed with status code ${status}`, "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    data: { success: false, errors: [{ code: 1000, message: "nope" }] }
  } as AxiosResponse);

describe("CloudflareWorkersSyncFns with build scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubWorkerTriggers([TRIGGER_ID]);
    patch.mockResolvedValue({ data: { success: true } });
    del.mockResolvedValue({ data: { success: true } });
  });

  it("writes build secrets in one request and deletes only stale variables of its own type", async () => {
    stubTrigger({
      API_KEY: { is_secret: true, value: null },
      STALE: { is_secret: true, value: null },
      PUBLIC_URL: { is_secret: false, value: "https://example.com" }
    });

    await syncSecrets(buildSync(), payloadOf({ API_KEY: "key", NEW_KEY: "new" }));

    expect(get).toHaveBeenCalledWith(VARIABLES_URL, expect.anything());
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledWith(
      VARIABLES_URL,
      { API_KEY: { value: "key", is_secret: true }, NEW_KEY: { value: "new", is_secret: true } },
      expect.anything()
    );
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith(`${VARIABLES_URL}/STALE`, expect.anything());
  });

  it("deletes nothing when secret deletion is prevented", async () => {
    stubTrigger({ STALE: { is_secret: true, value: null } });

    await syncSecrets(buildSync(undefined, { disableSecretDeletion: true }), payloadOf({ API_KEY: "key" }));

    expect(patch).toHaveBeenCalledTimes(1);
    expect(del).not.toHaveBeenCalled();
  });

  it("only deletes variables the key schema marks as managed", async () => {
    stubTrigger({
      INFISICAL_OLD: { is_secret: true, value: null },
      HAND_SET: { is_secret: true, value: null }
    });

    await syncSecrets(buildSync(undefined, { keySchema: "INFISICAL_{{secretKey}}" }), payloadOf({}));

    expect(patch).not.toHaveBeenCalled();
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith(`${VARIABLES_URL}/INFISICAL_OLD`, expect.anything());
  });

  it("fails without writing when a secret exists on the trigger as the other type", async () => {
    stubTrigger({ PUBLIC_URL: { is_secret: false, value: "https://example.com" } });

    await expect(syncSecrets(buildSync(), payloadOf({ PUBLIC_URL: "https://x.dev" }))).rejects.toThrow(
      /PUBLIC_URL.*nothing was synced/
    );
    expect(patch).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it("treats names that objects inherit, such as constructor, as ordinary variables", async () => {
    stubTrigger({ toString: { is_secret: true, value: null } });

    await syncSecrets(buildSync(), payloadOf({ constructor: "value" }));

    expect(patch).toHaveBeenCalledWith(
      VARIABLES_URL,
      { constructor: { value: "value", is_secret: true } },
      expect.anything()
    );
    expect(del).toHaveBeenCalledWith(`${VARIABLES_URL}/toString`, expect.anything());
  });

  it("fails without touching the trigger when it belongs to another Worker", async () => {
    stubWorkerTriggers(["0c9e2f7a-5b1d-4e3a-8c6f-9d2b4a7e1f30"]);
    stubTrigger({ STALE: { is_secret: true, value: null } });

    await expect(syncSecrets(buildSync(), payloadOf({ API_KEY: "key" }))).rejects.toThrow(
      /Worker 'my-worker' has no Workers Builds trigger/
    );
    await expect(CloudflareWorkersSyncFns.removeSecrets(buildSync(), payloadOf({ STALE: "x" }))).rejects.toThrow(
      SecretSyncError
    );
    expect(get).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it("names the permission and token type when Cloudflare refuses access", async () => {
    safeGet.mockRejectedValue(httpError(403));

    const error = await syncSecrets(buildSync(), payloadOf({ API_KEY: "key" })).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretSyncError);
    expect((error as SecretSyncError).message).toMatch(/Workers Builds Configuration Edit.*user API token/);
  });

  it("removes only the given secrets of its own type", async () => {
    stubTrigger({
      API_KEY: { is_secret: true, value: null },
      OTHER: { is_secret: true, value: null },
      PUBLIC_URL: { is_secret: false, value: "https://example.com" }
    });

    await CloudflareWorkersSyncFns.removeSecrets(buildSync(), payloadOf({ API_KEY: "key", PUBLIC_URL: "x" }));

    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith(`${VARIABLES_URL}/API_KEY`, expect.anything());
  });
});

describe("CreateCloudflareWorkersSyncSchema destinationConfig", () => {
  const parseConfig = (destinationConfig: Record<string, unknown>) =>
    CreateCloudflareWorkersSyncSchema.shape.destinationConfig.safeParse(destinationConfig);

  it("defaults scope to runtime", () => {
    const result = parseConfig({ scriptId: "my-worker" });
    expect(result.success && result.data.scope).toBe(CloudflareWorkersSyncScope.Runtime);
  });

  it("accepts a build sync with a trigger", () => {
    expect(parseConfig({ scriptId: "my-worker", scope: "build", triggerId: TRIGGER_ID }).success).toBe(true);
  });

  it.each([
    ["without a trigger", { scope: "build" }, "triggerId"],
    ["with a preview", { scope: "build", triggerId: TRIGGER_ID, previewName: "staging" }, "previewName"],
    ["as JSON", { scope: "build", triggerId: TRIGGER_ID, variableType: "json" }, "variableType"],
    ["with a trigger on a runtime sync", { scope: "runtime", triggerId: TRIGGER_ID }, "triggerId"]
  ])("rejects a config %s", (_, config, path) => {
    const result = parseConfig({ scriptId: "my-worker", ...config });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toContain(path);
  });
});
