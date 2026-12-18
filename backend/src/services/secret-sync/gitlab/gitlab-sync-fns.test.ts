import { beforeEach, describe, expect, it, vi } from "vitest";

import { GitLabConnectionMethod } from "@app/services/app-connection/gitlab";
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";

import { GitLabSyncScope } from "./gitlab-sync-enums";
import { GitLabSyncFns } from "./gitlab-sync-fns";
import { TGitLabSyncWithCredentials, TGitLabVariable } from "./gitlab-sync-types";

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));

const client = vi.hoisted(() => {
  const variablesApi = () => ({ all: vi.fn(), create: vi.fn(), edit: vi.fn(), remove: vi.fn() });
  return { ProjectVariables: variablesApi(), GroupVariables: variablesApi() };
});

vi.mock("@app/services/app-connection/gitlab/gitlab-connection-fns", () => ({
  getGitLabClient: vi.fn(async () => client),
  refreshGitLabToken: vi.fn()
}));

const KEY = "API_URL";
const VALUE = "https://$HOST/api";

const deps = {} as Parameters<typeof GitLabSyncFns.syncSecrets>[2];

const payload = (value = VALUE) => ({ flatten: () => ({ [KEY]: { value } }) }) as unknown as TSecretSyncPayload;

const existingVariable = (raw: boolean): TGitLabVariable => ({
  key: KEY,
  value: VALUE,
  protected: false,
  masked: false,
  environmentScope: "*",
  raw
});

describe.each([
  {
    scope: GitLabSyncScope.Project,
    api: client.ProjectVariables,
    resourceId: "1",
    destination: { projectId: "1", projectName: "project" }
  },
  {
    scope: GitLabSyncScope.Group,
    api: client.GroupVariables,
    resourceId: "2",
    destination: { groupId: "2", groupName: "group" }
  }
])("GitLab sync variable expansion ($scope scope)", ({ scope, api, resourceId, destination }) => {
  const buildSync = (shouldExpandVariableReferences?: boolean) =>
    ({
      destinationConfig: {
        scope,
        ...destination,
        targetEnvironment: "*",
        shouldProtectSecrets: false,
        shouldMaskSecrets: false,
        shouldHideSecrets: false,
        shouldExpandVariableReferences
      },
      connection: {
        method: GitLabConnectionMethod.AccessToken,
        credentials: { accessToken: "token", instanceUrl: "https://gitlab.example.com" }
      },
      environment: { slug: "dev" },
      syncOptions: { disableSecretDeletion: true }
    }) as unknown as TGitLabSyncWithCredentials;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { shouldExpandVariableReferences: true, raw: false },
    { shouldExpandVariableReferences: false, raw: true },
    { shouldExpandVariableReferences: undefined, raw: false }
  ])(
    "creates new variables with raw $raw when the option is $shouldExpandVariableReferences",
    async ({ shouldExpandVariableReferences, raw }) => {
      api.all.mockResolvedValue([]);

      await GitLabSyncFns.syncSecrets(buildSync(shouldExpandVariableReferences), payload(), deps);

      expect(api.create).toHaveBeenCalledWith(resourceId, KEY, VALUE, expect.objectContaining({ raw }));
    }
  );

  it("updates an existing variable whose expansion setting differs from the option", async () => {
    api.all.mockResolvedValue([existingVariable(false)]);

    await GitLabSyncFns.syncSecrets(buildSync(false), payload(), deps);

    expect(api.edit).toHaveBeenCalledWith(resourceId, KEY, VALUE, expect.objectContaining({ raw: true }));
  });

  it("leaves an existing variable alone when its expansion setting already matches", async () => {
    api.all.mockResolvedValue([existingVariable(true)]);

    await GitLabSyncFns.syncSecrets(buildSync(false), payload(), deps);

    expect(api.edit).not.toHaveBeenCalled();
  });

  it("never changes the expansion setting of existing variables when the option is unset", async () => {
    api.all.mockResolvedValue([existingVariable(true)]);

    await GitLabSyncFns.syncSecrets(buildSync(undefined), payload(), deps);
    expect(api.edit).not.toHaveBeenCalled();

    await GitLabSyncFns.syncSecrets(buildSync(undefined), payload("https://$HOST/v2"), deps);
    expect(api.edit).toHaveBeenCalledTimes(1);
    expect(api.edit.mock.calls[0][3]).not.toHaveProperty("raw");
  });
});
