import { beforeEach, describe, expect, test, vi } from "vitest";

import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";

import { GitLabConnectionMethod } from "./gitlab-connection-enums";
import { getGitLabConnectionClient } from "./gitlab-connection-fns";
import { TGitLabConnection } from "./gitlab-connection-types";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock("@app/lib/validator", () => ({
  blockLocalAndPrivateIpAddresses: vi.fn(),
  safeRequest: { post }
}));
vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => ({ SITE_URL: "https://infisical.example.com", isCloud: false })
}));
vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));
vi.mock("@app/services/app-connection/app-connection-fns", () => ({
  encryptAppConnectionCredentials: vi.fn(async () => Buffer.from("encrypted"))
}));

const instanceConfigService = new FakeInstanceConfigService();
vi.spyOn(instanceConfigService, "getOverridableEnv").mockResolvedValue({
  INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID: "client-id",
  INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_SECRET: "client-secret"
} as never);

const buildConnection = (expiresAt: Date) =>
  ({
    id: "connection-1",
    orgId: "org-1",
    method: GitLabConnectionMethod.OAuth,
    credentials: {
      accessToken: "expired-access",
      refreshToken: "refresh-1",
      expiresAt,
      instanceUrl: "https://gitlab.example.com"
    }
  }) as TGitLabConnection;

const getClient = (connection: TGitLabConnection, appConnectionDAL = { updateById: vi.fn() }) =>
  getGitLabConnectionClient(connection, appConnectionDAL, {} as never, instanceConfigService);

beforeEach(() => {
  post.mockReset();
  post.mockResolvedValue({
    data: {
      access_token: "new-access",
      refresh_token: "refresh-2",
      expires_in: 7200,
      token_type: "bearer",
      created_at: 0
    }
  });
});

describe("getGitLabConnectionClient with an expired OAuth token", () => {
  test("gives the caller's connection the new tokens, so a clone URL built from it is not expired", async () => {
    const connection = buildConnection(new Date(Date.now() - 60_000));
    const appConnectionDAL = { updateById: vi.fn() };

    await getClient(connection, appConnectionDAL);

    expect(connection.credentials).toMatchObject({ accessToken: "new-access", refreshToken: "refresh-2" });
    expect(appConnectionDAL.updateById).toHaveBeenCalledTimes(1);
  });

  test("refreshes one time when the same connection gets a second client", async () => {
    const connection = buildConnection(new Date(Date.now() - 60_000));

    await getClient(connection);
    await getClient(connection);

    expect(post).toHaveBeenCalledTimes(1);
  });

  test("leaves a connection that is still valid as it is", async () => {
    const connection = buildConnection(new Date(Date.now() + 60 * 60_000));

    await getClient(connection);

    expect(post).not.toHaveBeenCalled();
    expect(connection.credentials.accessToken).toBe("expired-access");
  });
});
