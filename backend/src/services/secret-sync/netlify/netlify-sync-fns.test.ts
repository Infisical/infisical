import { AxiosError, AxiosResponse } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SecretSyncError } from "../secret-sync-errors";
import { TSecretSyncPayload } from "../secret-sync-payload";
import { NetlifySyncFns } from "./netlify-sync-fns";
import { TNetlifySyncWithCredentials } from "./netlify-sync-types";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));

const { getVariables, createVariable, updateVariableValue } = vi.hoisted(() => ({
  getVariables: vi.fn(),
  createVariable: vi.fn(),
  updateVariableValue: vi.fn()
}));
vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/domains/platform/app-connections/ce/module")>()),
  NetlifyClient: class {
    getVariables = getVariables;

    createVariable = createVariable;

    updateVariableValue = updateVariableValue;
  }
}));

const sync = {
  destination: "netlify",
  destinationConfig: { accountId: "account-id", siteId: "site-id", context: "all" },
  environment: { slug: "prod" },
  syncOptions: { disableSecretDeletion: true },
  connection: { method: "access-token", credentials: { accessToken: "token" } }
} as unknown as TNetlifySyncWithCredentials;

const payloadOf = (keys: string[]) =>
  ({
    flatten: () => Object.fromEntries(keys.map((key) => [key, { value: `${key}-value` }]))
  }) as unknown as TSecretSyncPayload;

const axiosErrorWithStatus = (status: number) =>
  new AxiosError("Request failed", undefined, undefined, undefined, {
    status,
    data: { message: "rejected" }
  } as AxiosResponse);

const syncWithContext = (context?: string) =>
  ({
    ...sync,
    destinationConfig: { accountId: "account-id", siteId: "site-id", context }
  }) as unknown as TNetlifySyncWithCredentials;

describe("NetlifySyncFns.getSecrets", () => {
  beforeEach(() => {
    getVariables.mockReset();
  });

  it("imports the value for the sync's deploy context", async () => {
    getVariables.mockResolvedValue([
      {
        key: "DATABASE_URL",
        values: [
          { context: "dev", value: "dev-db" },
          { context: "production", value: "prod-db" }
        ]
      }
    ]);

    const secrets = await NetlifySyncFns.getSecrets(syncWithContext("production"));

    expect(secrets).toEqual({ DATABASE_URL: { value: "prod-db" } });
  });

  it("prefers the sync's deploy context over the all-context value", async () => {
    getVariables.mockResolvedValue([
      {
        key: "DATABASE_URL",
        values: [
          { context: "all", value: "shared-db" },
          { context: "production", value: "prod-db" }
        ]
      }
    ]);

    const secrets = await NetlifySyncFns.getSecrets(syncWithContext("production"));

    expect(secrets).toEqual({ DATABASE_URL: { value: "prod-db" } });
  });

  it("falls back to the all-context value when the sync's context is missing", async () => {
    getVariables.mockResolvedValue([
      {
        key: "API_KEY",
        values: [
          { context: "dev", value: "dev-key" },
          { context: "all", value: "shared-key" }
        ]
      }
    ]);

    const secrets = await NetlifySyncFns.getSecrets(syncWithContext("production"));

    expect(secrets).toEqual({ API_KEY: { value: "shared-key" } });
  });

  it("skips variables without a value for the sync's context", async () => {
    getVariables.mockResolvedValue([
      { key: "DEV_ONLY", values: [{ context: "dev", value: "dev-only" }] },
      { key: "PROD_ONLY", values: [{ context: "production", value: "prod-only" }] }
    ]);

    const secrets = await NetlifySyncFns.getSecrets(syncWithContext("production"));

    expect(secrets).toEqual({ PROD_ONLY: { value: "prod-only" } });
  });

  it("skips secret variables", async () => {
    getVariables.mockResolvedValue([
      {
        key: "PRIVATE_KEY",
        is_secret: true,
        values: [{ context: "production", value: "secret-value" }]
      }
    ]);

    const secrets = await NetlifySyncFns.getSecrets(syncWithContext("production"));

    expect(secrets).toEqual({});
  });
});

describe("NetlifySyncFns.syncSecrets", () => {
  beforeEach(() => {
    getVariables.mockReset();
    createVariable.mockReset();
    updateVariableValue.mockReset();
    getVariables.mockResolvedValue([{ key: "EXISTING", values: [] }]);
  });

  it("fails without retry when listing variables is rejected with 400", async () => {
    getVariables.mockRejectedValue(axiosErrorWithStatus(400));

    const error = await NetlifySyncFns.syncSecrets(sync, payloadOf(["NEW"])).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(SecretSyncError);
    expect((error as SecretSyncError).shouldRetry).toBe(false);
    expect((error as SecretSyncError).secretKey).toBeUndefined();
  });

  it("fails without retry when Netlify rejects a new variable with 400", async () => {
    createVariable.mockRejectedValue(axiosErrorWithStatus(400));

    const error = await NetlifySyncFns.syncSecrets(sync, payloadOf(["NEW"])).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(SecretSyncError);
    expect((error as SecretSyncError).shouldRetry).toBe(false);
    expect((error as SecretSyncError).secretKey).toBe("NEW");
  });

  it("fails without retry when Netlify rejects an updated variable with 400", async () => {
    updateVariableValue.mockRejectedValue(axiosErrorWithStatus(400));

    const error = await NetlifySyncFns.syncSecrets(sync, payloadOf(["EXISTING"])).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(SecretSyncError);
    expect((error as SecretSyncError).shouldRetry).toBe(false);
    expect((error as SecretSyncError).secretKey).toBe("EXISTING");
  });

  it("keeps retrying when Netlify fails with a server error", async () => {
    createVariable.mockRejectedValue(axiosErrorWithStatus(500));

    const error = await NetlifySyncFns.syncSecrets(sync, payloadOf(["NEW"])).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(SecretSyncError);
    expect((error as SecretSyncError).shouldRetry).toBe(true);
  });
});
