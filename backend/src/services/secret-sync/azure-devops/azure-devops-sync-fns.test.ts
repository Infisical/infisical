import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestGetMock, requestDeleteMock } = vi.hoisted(() => ({
  requestGetMock: vi.fn<(url: string, config: { headers: { Authorization: string } }) => Promise<unknown>>(),
  requestDeleteMock: vi.fn<(url: string, config: { headers: { Authorization: string } }) => Promise<unknown>>()
}));

vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: { get: requestGetMock, delete: requestDeleteMock }
}));
/* eslint-disable import/first */
import { AzureDevOpsClient, AzureDevOpsConnectionMethod } from "@app/domains/platform/app-connections/ce/module";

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

describe("Azure DevOps sync URL encoding", () => {
  const makeSyncWithSpecialChars = () =>
    ({
      connectionId: "connection-id",
      connection: { method: AzureDevOpsConnectionMethod.AccessToken, credentials: { orgName: "my org/team#1" } },
      destinationConfig: { devopsProjectId: "proj id&x=1" },
      environment: { name: "dev" }
    }) as unknown as TAzureDevOpsSyncWithCredentials;

  beforeEach(() => {
    requestGetMock.mockReset();
    requestDeleteMock.mockReset().mockResolvedValue({});
    getConnectionTokenMock.mockReset().mockResolvedValue("token");
  });

  it("URL-encodes orgName when fetching variable group details in getSecrets", async () => {
    requestGetMock
      .mockResolvedValueOnce({ data: { count: 1, value: [{ id: 42, name: "dev" }] } })
      .mockResolvedValueOnce({ data: { variables: { API_KEY: { value: "secret", isSecret: true } } } });

    const syncFns = azureDevOpsSyncFactory({} as unknown as Parameters<typeof azureDevOpsSyncFactory>[0]);
    const secrets = await syncFns.getSecrets(makeSyncWithSpecialChars());

    expect(secrets).toEqual({ API_KEY: { value: "secret" } });
    expect(requestGetMock.mock.calls[0][0]).toContain("/my%20org%2Fteam%231/proj%20id%26x%3D1/");
    expect(requestGetMock.mock.calls[1][0]).toContain("/my%20org%2Fteam%231/_apis/distributedtask/variablegroups/42");
  });

  it("URL-encodes orgName and devopsProjectId when deleting variable groups in removeSecrets", async () => {
    requestGetMock.mockResolvedValueOnce({ data: { count: 1, value: [{ id: 42, name: "dev" }] } });

    const syncFns = azureDevOpsSyncFactory({} as unknown as Parameters<typeof azureDevOpsSyncFactory>[0]);
    await syncFns.removeSecrets(makeSyncWithSpecialChars());

    expect(requestDeleteMock).toHaveBeenCalledTimes(1);
    expect(requestDeleteMock.mock.calls[0][0]).toContain(
      "/my%20org%2Fteam%231/_apis/distributedtask/variablegroups/42?projectIds=proj%20id%26x%3D1&api-version=7.1"
    );
  });
});
