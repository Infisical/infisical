import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestGetMock, requestPutMock } = vi.hoisted(() => ({
  requestGetMock: vi.fn<(url: string, config: { headers: { Authorization: string } }) => Promise<unknown>>(),
  requestPutMock: vi.fn<
    (url: string, body: { variables: Record<string, unknown> }, config: { headers: Record<string, string> }) => Promise<unknown>
  >()
}));

vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: { get: requestGetMock, put: requestPutMock }
}));
/* eslint-disable import/first */
import { AzureDevOpsClient, AzureDevOpsConnectionMethod } from "@app/domains/platform/app-connections/ce/module";
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";

import { azureDevOpsSyncFactory } from "./azure-devops-sync-fns";
import { TAzureDevOpsSyncWithCredentials } from "./azure-devops-sync-types";
/* eslint-enable import/first */

const getConnectionTokenMock = vi.spyOn(AzureDevOpsClient.prototype, "getAccessToken");

const makeSync = (method: AzureDevOpsConnectionMethod) =>
  ({
    connectionId: "connection-id",
    connection: { method, credentials: { orgName: "contoso" } },
    destinationConfig: { devopsProjectId: "project-id" },
    environment: { name: "dev" }
  }) as unknown as TAzureDevOpsSyncWithCredentials;

const getAuthorizationHeader = async (method: AzureDevOpsConnectionMethod) => {
  const syncFns = azureDevOpsSyncFactory({} as unknown as Parameters<typeof azureDevOpsSyncFactory>[0]);
  await syncFns.getSecrets(makeSync(method));
  return requestGetMock.mock.calls[0][1].headers.Authorization;
};

describe("Azure DevOps sync authorization header", () => {
  beforeEach(() => {
    requestGetMock.mockReset().mockResolvedValue({ data: { count: 0, value: [] } });
    getConnectionTokenMock.mockReset().mockResolvedValue("token");
  });

  it.each([
    AzureDevOpsConnectionMethod.OAuth,
    AzureDevOpsConnectionMethod.ClientSecret,
    AzureDevOpsConnectionMethod.ManagedIdentity
  ])("sends the Entra access token as Bearer for %s", async (method) => {
    expect(await getAuthorizationHeader(method)).toBe("Bearer token");
  });

  it("sends a personal access token as Basic", async () => {
    expect(await getAuthorizationHeader(AzureDevOpsConnectionMethod.AccessToken)).toBe(
      `Basic ${Buffer.from(":token").toString("base64")}`
    );
  });
});

describe("Azure DevOps sync disableSecretDeletion", () => {
  const payload = {
    flatten: () => ({
      API_KEY: { value: "new-value" }
    })
  } as unknown as TSecretSyncPayload;

  const makeSync = (disableSecretDeletion: boolean) =>
    ({
      connectionId: "connection-id",
      connection: { method: AzureDevOpsConnectionMethod.AccessToken, credentials: { orgName: "contoso" } },
      destinationConfig: { devopsProjectId: "project-id" },
      environment: { name: "dev" },
      syncOptions: { disableSecretDeletion }
    }) as unknown as TAzureDevOpsSyncWithCredentials;

  beforeEach(() => {
    requestGetMock.mockReset();
    requestPutMock.mockReset().mockResolvedValue({});
    getConnectionTokenMock.mockReset().mockResolvedValue("token");
  });

  it("preserves unmanaged destination variables when disableSecretDeletion is true", async () => {
    requestGetMock
      .mockResolvedValueOnce({ data: { count: 1, value: [{ id: 42, name: "dev" }] } })
      .mockResolvedValueOnce({
        data: {
          variables: {
            EXISTING_PLAIN: { value: "keep", isSecret: false },
            EXISTING_SECRET: { isSecret: true },
            API_KEY: { value: "old-value", isSecret: true }
          }
        }
      });

    const syncFns = azureDevOpsSyncFactory({} as unknown as Parameters<typeof azureDevOpsSyncFactory>[0]);
    await syncFns.syncSecrets(makeSync(true), payload);

    expect(requestGetMock).toHaveBeenCalledTimes(2);
    expect(requestPutMock).toHaveBeenCalledTimes(1);
    expect(requestPutMock.mock.calls[0][1].variables).toEqual({
      EXISTING_PLAIN: { value: "keep", isSecret: false },
      EXISTING_SECRET: { isSecret: true },
      API_KEY: { value: "new-value", isSecret: true }
    });
  });

  it("replaces destination variables when disableSecretDeletion is false", async () => {
    requestGetMock.mockResolvedValueOnce({ data: { count: 1, value: [{ id: 42, name: "dev" }] } });

    const syncFns = azureDevOpsSyncFactory({} as unknown as Parameters<typeof azureDevOpsSyncFactory>[0]);
    await syncFns.syncSecrets(makeSync(false), payload);

    expect(requestGetMock).toHaveBeenCalledTimes(1);
    expect(requestPutMock).toHaveBeenCalledTimes(1);
    expect(requestPutMock.mock.calls[0][1].variables).toEqual({
      API_KEY: { value: "new-value", isSecret: true }
    });
  });
});
