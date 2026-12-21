import { beforeEach, describe, expect, test, vi } from "vitest";

import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";

import { GitLabConnectionMethod } from "../../models/providers/gitlab/gitlab-connection-enums";
import { TGitLabConnection } from "../../models/providers/gitlab/gitlab-connection-types";
import { GitLabClient } from "./client";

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

const buildClient = (connection: TGitLabConnection, saveRefreshedCredentials = vi.fn()) =>
  new GitLabClient(connection, {
    connectionAccessService: { findById: vi.fn(), reveal: vi.fn(), saveRefreshedCredentials },
    instanceConfigService
  });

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

describe("GitLabClient with an expired OAuth token", () => {
  test("gives the caller's connection the new tokens, so a clone URL built from it is not expired", async () => {
    const connection = buildConnection(new Date(Date.now() - 60_000));
    const saveRefreshedCredentials = vi.fn();

    await buildClient(connection, saveRefreshedCredentials).createSdkClient();

    expect(connection.credentials).toMatchObject({ accessToken: "new-access", refreshToken: "refresh-2" });
    expect(saveRefreshedCredentials).toHaveBeenCalledTimes(1);
  });

  test("refreshes one time when a second client is built from the same connection", async () => {
    const connection = buildConnection(new Date(Date.now() - 60_000));

    await buildClient(connection).createSdkClient();
    await buildClient(connection).createSdkClient();

    expect(post).toHaveBeenCalledTimes(1);
  });

  test("leaves a connection that is still valid as it is", async () => {
    const connection = buildConnection(new Date(Date.now() + 60 * 60_000));

    await buildClient(connection).createSdkClient();

    expect(post).not.toHaveBeenCalled();
    expect(connection.credentials.accessToken).toBe("expired-access");
  });
});
