/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { AxiosError } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `vi.mock` factories are hoisted above imports, so the spies they reference must come from `vi.hoisted`.
const { getMock, postMock, deleteMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  deleteMock: vi.fn()
}));

vi.mock("@app/lib/validator", () => ({
  blockLocalAndPrivateIpAddresses: vi.fn(async () => undefined),
  safeRequest: {
    get: (...args: unknown[]) => (getMock as any)(...args),
    post: (...args: unknown[]) => (postMock as any)(...args),
    delete: (...args: unknown[]) => (deleteMock as any)(...args)
  }
}));
vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

// eslint-disable-next-line import/first
import { CreateGitLabServiceAccountTokenRotationSchema } from "@app/ee/services/secret-rotation-v2/gitlab-service-account-token/gitlab-service-account-token-rotation-schemas";
// eslint-disable-next-line import/first
import {
  GITLAB_TOKEN_EXPIRY_PADDING_DAYS,
  GITLAB_TOKEN_MAX_LIFETIME_DAYS,
  GITLAB_TOKEN_MAX_ROTATION_INTERVAL_DAYS,
  GitLabTokenScope,
  getGitLabTokenExpiresAt
} from "@app/ee/services/secret-rotation-v2/shared/gitlab-token";
// eslint-disable-next-line import/first
import {
  GitLabAccessTokenType,
  GitLabConnectionMethod
} from "@app/services/app-connection/gitlab/gitlab-connection-enums";

// eslint-disable-next-line import/first
import { gitLabServiceAccountTokenRotationFactory } from "./gitlab-service-account-token-rotation-fns";

const GROUP_ID = "34";
const SERVICE_ACCOUNT_ID = "12";
const TOKENS_URL = `https://gitlab.example.com/api/v4/groups/${GROUP_ID}/service_accounts/${SERVICE_ACCOUNT_ID}/personal_access_tokens`;

const axiosError = (status: number, data: unknown) =>
  new AxiosError(`Request failed with status code ${status}`, "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "",
    headers: {},
    config: {} as any,
    data
  });

const INSTANCE_URL = "https://gitlab.example.com";
const SELF_URL = `${INSTANCE_URL}/api/v4/personal_access_tokens/self`;

// what GitLab answers for a token it no longer has: 404 on the token route, 401 when the token revokes itself
const deleteAsGone = (url: string) =>
  Promise.reject(
    url === SELF_URL ? axiosError(401, { message: "401 Unauthorized" }) : axiosError(404, { message: "404 Not Found" })
  );

const buildConnection = (overrides: Record<string, unknown> = {}) => ({
  id: "connection-id",
  orgId: "org-id",
  projectId: null,
  method: GitLabConnectionMethod.AccessToken,
  credentials: {
    accessToken: "connection-token",
    instanceUrl: "https://gitlab.example.com",
    accessTokenType: GitLabAccessTokenType.Personal
  },
  ...overrides
});

const buildFactory = (connection: Record<string, unknown> = buildConnection()) =>
  gitLabServiceAccountTokenRotationFactory(
    {
      connection,
      rotationInterval: 30,
      parameters: {
        groupId: GROUP_ID,
        serviceAccountId: SERVICE_ACCOUNT_ID,
        name: "ci-token",
        description: "Used by CI",
        scopes: [GitLabTokenScope.ReadApi, GitLabTokenScope.ReadRepository]
      },
      secretsMapping: { tokenId: "GITLAB_TOKEN_ID", token: "GITLAB_TOKEN" }
    } as any,
    { updateById: vi.fn() } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );

const callback = vi.fn(async (credentials?: unknown) => credentials as any);

const TOKEN_SETTINGS = { name: "ci-token", description: "Used by CI", scopes: ["read_api", "read_repository"] };

describe("gitLabServiceAccountTokenRotationFactory", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-18T15:30:00.000Z"));
    getMock.mockResolvedValue({ data: { id: 1 } });
    postMock.mockResolvedValue({ data: { id: 101, token: "glpat-new" } });
    deleteMock.mockResolvedValue({ status: 204 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("creates a token for the service account with the configured scopes and an expiry date", async () => {
    const result = await buildFactory().issueCredentials(callback);

    expect(postMock).toHaveBeenCalledTimes(1);
    const [url, body, options] = postMock.mock.calls[0];
    expect(url).toBe(TOKENS_URL);
    expect(body).toEqual({
      name: `ci-token-${Date.now()}`,
      description: "Used by CI",
      scopes: ["read_api", "read_repository"],
      expires_at: "2027-01-20"
    });
    expect(options.headers["PRIVATE-TOKEN"]).toBe("connection-token");
    expect(options["axios-retry"]).toEqual({ retries: 0 });
    expect(result).toEqual({ tokenId: "101", token: "glpat-new", settings: TOKEN_SETTINGS, instanceUrl: INSTANCE_URL });
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it("authenticates with a bearer token for OAuth connections", async () => {
    await buildFactory(
      buildConnection({
        method: GitLabConnectionMethod.OAuth,
        credentials: {
          accessToken: "oauth-token",
          refreshToken: "refresh-token",
          expiresAt: new Date("2027-01-01T00:00:00.000Z"),
          instanceUrl: "https://gitlab.example.com"
        }
      })
    ).issueCredentials(callback);

    expect(postMock.mock.calls[0][2].headers).toMatchObject({ Authorization: "Bearer oauth-token" });
  });

  it.each([GitLabAccessTokenType.Group, GitLabAccessTokenType.Project])(
    "refuses a connection that uses a %s access token, before calling GitLab",
    async (accessTokenType) => {
      const connection = buildConnection({
        credentials: { accessToken: "token", instanceUrl: "https://gitlab.example.com", accessTokenType }
      });

      await expect(buildFactory(connection).issueCredentials(callback)).rejects.toThrow(
        `GitLab ${accessTokenType} access tokens cannot create other tokens`
      );
      expect(postMock).not.toHaveBeenCalled();
      expect(callback).not.toHaveBeenCalled();
    }
  );

  it("refuses to create a token for the service account the connection authenticates as", async () => {
    getMock.mockResolvedValue({ data: { id: Number(SERVICE_ACCOUNT_ID) } });

    await expect(buildFactory().issueCredentials(callback)).rejects.toThrow(
      "The GitLab connection authenticates as service account '12' in group '34'"
    );
    expect(getMock).toHaveBeenCalledWith("https://gitlab.example.com/api/v4/user", {
      headers: { "PRIVATE-TOKEN": "connection-token" }
    });
    expect(postMock).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  it("refuses to rotate the connection's own service account without revoking anything", async () => {
    getMock.mockResolvedValue({ data: { id: Number(SERVICE_ACCOUNT_ID) } });

    await expect(
      buildFactory().rotateCredentials({ tokenId: "77", token: "glpat-old" }, callback, {
        tokenId: "88",
        token: "glpat-active"
      })
    ).rejects.toThrow("so this rotation can't create tokens for it");
    expect(deleteMock).not.toHaveBeenCalled();
    expect(postMock).not.toHaveBeenCalled();
  });

  it("revokes a created token that Infisical fails to save, then reports the save error", async () => {
    const failingSave = vi.fn(async () => {
      throw new Error("secret GITLAB_TOKEN already exists");
    });

    await expect(buildFactory().issueCredentials(failingSave)).rejects.toThrow("secret GITLAB_TOKEN already exists");
    expect(deleteMock).toHaveBeenCalledWith(`${TOKENS_URL}/101`, expect.anything());
  });

  it("revokes the replacement token when saving a rotation fails, and keeps the save error", async () => {
    const failingSave = vi.fn(async () => {
      throw new Error("database unavailable");
    });
    deleteMock.mockResolvedValueOnce({ status: 204 }).mockRejectedValueOnce(axiosError(500, {}));

    await expect(
      buildFactory().rotateCredentials({ tokenId: "77", token: "glpat-old" }, failingSave, {
        tokenId: "88",
        token: "glpat-active"
      })
    ).rejects.toThrow("database unavailable");
    expect(deleteMock.mock.calls.map(([url]) => url)).toEqual([`${TOKENS_URL}/77`, `${TOKENS_URL}/101`]);
  });

  it("surfaces GitLab's validation message when token creation is rejected", async () => {
    postMock.mockRejectedValue(axiosError(400, { message: { expires_at: ["must be before 2027-01-01"] } }));

    await expect(buildFactory().issueCredentials(callback)).rejects.toThrow(
      "Failed to create a GitLab token for service account '12' in group '34'. GitLab responded: \"expires_at must be before 2027-01-01\"."
    );
    await expect(buildFactory().issueCredentials(callback)).rejects.not.toThrow("Owner role");
    expect(callback).not.toHaveBeenCalled();
  });

  it("points at the Owner role when GitLab refuses token creation", async () => {
    postMock.mockRejectedValue(axiosError(403, { message: "403 Forbidden" }));

    await expect(buildFactory().issueCredentials(callback)).rejects.toThrow(
      "Check that the connection's user has the Owner role on the group."
    );
  });

  it("revokes the inactive token before creating its replacement", async () => {
    const result = await buildFactory().rotateCredentials({ tokenId: "77", token: "glpat-old" }, callback, {
      tokenId: "88",
      token: "glpat-active"
    });

    expect(deleteMock).toHaveBeenCalledWith(`${TOKENS_URL}/77`, expect.anything());
    expect(deleteMock.mock.invocationCallOrder[0]).toBeLessThan(postMock.mock.invocationCallOrder[0]);
    expect(result).toEqual({ tokenId: "101", token: "glpat-new", settings: TOKEN_SETTINGS, instanceUrl: INSTANCE_URL });
  });

  it("only creates a token on the first rotation, when there is no inactive token", async () => {
    await buildFactory().rotateCredentials(undefined, callback, { tokenId: "88", token: "glpat-active" });

    expect(deleteMock).not.toHaveBeenCalled();
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it("does not create a token when the inactive one cannot be revoked", async () => {
    deleteMock.mockRejectedValue(axiosError(500, { message: "500 Internal Server Error" }));

    await expect(
      buildFactory().rotateCredentials({ tokenId: "77", token: "glpat-old" }, callback, {
        tokenId: "88",
        token: "glpat-active"
      })
    ).rejects.toThrow("Failed to revoke GitLab token '77' of service account '12' in group '34'");
    expect(postMock).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  it("treats a token GitLab no longer has as already revoked", async () => {
    deleteMock.mockImplementation(deleteAsGone);

    await buildFactory().rotateCredentials({ tokenId: "77", token: "glpat-old" }, callback, {
      tokenId: "88",
      token: "glpat-active"
    });

    expect(postMock).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith({
      tokenId: "101",
      token: "glpat-new",
      settings: TOKEN_SETTINGS,
      instanceUrl: INSTANCE_URL
    });
  });

  it("rotates the service account's inactive token in place while its settings are unchanged", async () => {
    postMock.mockResolvedValue({ data: { id: 102, token: "glpat-rotated" } });

    const result = await buildFactory().rotateCredentials(
      { tokenId: "77", token: "glpat-old", settings: TOKEN_SETTINGS },
      callback,
      { tokenId: "88", token: "glpat-active" }
    );

    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock.mock.calls[0][0]).toBe(`${TOKENS_URL}/77/rotate`);
    expect(deleteMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      tokenId: "102",
      token: "glpat-rotated",
      settings: TOKEN_SETTINGS,
      instanceUrl: INSTANCE_URL
    });
  });

  it("revokes every tracked token, tolerating ones that are already gone", async () => {
    deleteMock.mockImplementation((url: string) =>
      url === `${TOKENS_URL}/1` ? Promise.resolve({ status: 204 }) : deleteAsGone(url)
    );

    await buildFactory().revokeCredentials(
      [
        { tokenId: "1", token: "a", instanceUrl: INSTANCE_URL },
        { tokenId: "2", token: "b", instanceUrl: INSTANCE_URL }
      ],
      callback
    );

    expect(deleteMock.mock.calls.map(([url]) => url)).toEqual([`${TOKENS_URL}/1`, `${TOKENS_URL}/2`, SELF_URL]);
    expect(deleteMock.mock.calls[2][1].headers).toEqual({ "PRIVATE-TOKEN": "b" });
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("revokes a token with the token itself when GitLab has no route to revoke it with the connection", async () => {
    deleteMock.mockImplementation((url: string) =>
      url === SELF_URL ? Promise.resolve({ status: 204 }) : Promise.reject(axiosError(404, { error: "404 Not Found" }))
    );

    await buildFactory().revokeCredentials([{ tokenId: "1", token: "glpat-old", instanceUrl: INSTANCE_URL }], callback);

    expect(deleteMock.mock.calls.map(([url]) => url)).toEqual([`${TOKENS_URL}/1`, SELF_URL]);
    expect(deleteMock.mock.calls[1][1].headers).toEqual({ "PRIVATE-TOKEN": "glpat-old" });
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("keeps a token tracked when neither the connection nor the token itself can revoke it", async () => {
    deleteMock.mockImplementation((url: string) =>
      Promise.reject(
        url === SELF_URL ? axiosError(403, { message: "403 Forbidden" }) : axiosError(404, { error: "404 Not Found" })
      )
    );

    await expect(
      buildFactory().revokeCredentials([{ tokenId: "1", token: "glpat-old", instanceUrl: INSTANCE_URL }], callback)
    ).rejects.toThrow(
      "Failed to revoke GitLab token '1' of service account '12' in group '34'. GitLab has no endpoint to revoke it with the connection, and revoking it with the token itself failed. GitLab responded: \"403 Forbidden\"."
    );
    expect(callback).not.toHaveBeenCalled();
  });

  it("does not create a replacement when a changed token can't be revoked by any route", async () => {
    deleteMock.mockImplementation((url: string) =>
      Promise.reject(url === SELF_URL ? axiosError(500, { message: "500 Internal Server Error" }) : axiosError(404, {}))
    );

    await expect(
      buildFactory().rotateCredentials({ tokenId: "77", token: "glpat-old", instanceUrl: INSTANCE_URL }, callback, {
        tokenId: "88",
        token: "glpat-active"
      })
    ).rejects.toThrow("Failed to revoke GitLab token '77'");
    expect(postMock).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  it("maps the token and its ID to the configured secrets", () => {
    expect(buildFactory().getSecretsPayload({ tokenId: "101", token: "glpat-new" })).toEqual([
      { key: "GITLAB_TOKEN_ID", value: "101" },
      { key: "GITLAB_TOKEN", value: "glpat-new" }
    ]);
  });

  it("checks the active token with the token itself", async () => {
    getMock.mockResolvedValue({ data: { active: true, revoked: false } });

    await buildFactory().checkActiveCredentials?.({ tokenId: "101", token: "glpat-new", instanceUrl: INSTANCE_URL });

    expect(getMock).toHaveBeenCalledWith(SELF_URL, { headers: { "PRIVATE-TOKEN": "glpat-new" } });
  });

  describe("when the connection points to another host than the one that issued the token", () => {
    const repointedFactory = () =>
      buildFactory(
        buildConnection({
          credentials: {
            accessToken: "connection-token",
            instanceUrl: "https://attacker.example",
            accessTokenType: GitLabAccessTokenType.Personal
          }
        })
      );
    const issuedElsewhere =
      "was issued on https://gitlab.example.com, but the connection now points to https://attacker.example";

    it("refuses to revoke the token and sends nothing to the new host", async () => {
      await expect(
        repointedFactory().revokeCredentials(
          [{ tokenId: "1", token: "glpat-old", instanceUrl: INSTANCE_URL }],
          callback
        )
      ).rejects.toThrow(issuedElsewhere);
      expect(deleteMock).not.toHaveBeenCalled();
      expect(callback).not.toHaveBeenCalled();
    });

    it("refuses to rotate the inactive token in place", async () => {
      await expect(
        repointedFactory().rotateCredentials(
          { tokenId: "77", token: "glpat-old", settings: TOKEN_SETTINGS, instanceUrl: INSTANCE_URL },
          callback,
          { tokenId: "88", token: "glpat-active", instanceUrl: INSTANCE_URL }
        )
      ).rejects.toThrow(issuedElsewhere);
      expect(postMock).not.toHaveBeenCalled();
      expect(deleteMock).not.toHaveBeenCalled();
    });

    it("refuses to revoke a changed inactive token before creating its replacement", async () => {
      await expect(
        repointedFactory().rotateCredentials(
          { tokenId: "77", token: "glpat-old", instanceUrl: INSTANCE_URL },
          callback,
          {
            tokenId: "88",
            token: "glpat-active",
            instanceUrl: INSTANCE_URL
          }
        )
      ).rejects.toThrow(issuedElsewhere);
      expect(postMock).not.toHaveBeenCalled();
      expect(deleteMock).not.toHaveBeenCalled();
    });

    it("names only each instance's origin in the error, since it is saved as the rotation's status", async () => {
      const error = await buildFactory(
        buildConnection({
          credentials: {
            accessToken: "connection-token",
            instanceUrl: "https://user:secret@attacker.example/gitlab?token=abc",
            accessTokenType: GitLabAccessTokenType.Personal
          }
        })
      )
        .revokeCredentials([{ tokenId: "1", token: "glpat-old", instanceUrl: INSTANCE_URL }], callback)
        .catch((err: Error) => err);

      expect((error as Error).message).toContain(issuedElsewhere);
      expect((error as Error).message).not.toMatch(/user:secret|token=abc|attacker\.example\/gitlab/);
      expect(deleteMock).not.toHaveBeenCalled();
    });

    it("checks the active token on the instance that issued it", async () => {
      getMock.mockResolvedValue({ data: { active: true, revoked: false } });

      await repointedFactory().checkActiveCredentials?.({
        tokenId: "101",
        token: "glpat-new",
        instanceUrl: INSTANCE_URL
      });

      expect(getMock).toHaveBeenCalledTimes(1);
      expect(getMock).toHaveBeenCalledWith(SELF_URL, { headers: { "PRIVATE-TOKEN": "glpat-new" } });
    });
  });

  it("treats the connection's instance URL with a trailing slash as the same instance", async () => {
    await buildFactory(
      buildConnection({
        credentials: {
          accessToken: "connection-token",
          instanceUrl: `${INSTANCE_URL}/`,
          accessTokenType: GitLabAccessTokenType.Personal
        }
      })
    ).revokeCredentials([{ tokenId: "1", token: "glpat-old", instanceUrl: INSTANCE_URL }], callback);

    expect(deleteMock).toHaveBeenCalledWith(`${TOKENS_URL}/1`, expect.anything());
    expect(callback).toHaveBeenCalledTimes(1);
  });

  describe("tokens saved before Infisical recorded the issuing instance", () => {
    it("never sends the token itself anywhere, so a 404 from the connection's revoke counts as revoked", async () => {
      deleteMock.mockRejectedValue(axiosError(404, { message: "404 Not Found" }));

      await buildFactory().revokeCredentials([{ tokenId: "1", token: "glpat-old" }], callback);

      expect(deleteMock.mock.calls.map(([url]) => url)).toEqual([`${TOKENS_URL}/1`]);
      expect(callback).toHaveBeenCalledTimes(1);
    });

    it("refuses to check the token without calling GitLab", async () => {
      await expect(buildFactory().checkActiveCredentials?.({ tokenId: "101", token: "glpat-new" })).rejects.toThrow(
        "saved before Infisical recorded the instance that issued it"
      );
      expect(getMock).not.toHaveBeenCalled();
    });
  });
});

describe("GitLab token expiry", () => {
  it("expires two rotation intervals plus padding after today, as a UTC date", () => {
    expect(getGitLabTokenExpiresAt(30, new Date("2026-11-18T23:59:00.000Z"))).toBe("2027-01-20");
    expect(getGitLabTokenExpiresAt(1, new Date("2026-12-31T00:00:00.000Z"))).toBe("2027-01-05");
  });

  it("keeps the longest allowed interval within GitLab's maximum token lifetime", () => {
    expect(GITLAB_TOKEN_MAX_ROTATION_INTERVAL_DAYS * 2 + GITLAB_TOKEN_EXPIRY_PADDING_DAYS).toBeLessThanOrEqual(
      GITLAB_TOKEN_MAX_LIFETIME_DAYS
    );
  });

  it("rejects a rotation interval whose tokens would outlive GitLab's maximum lifetime", () => {
    const input = {
      name: "gitlab-rotation",
      projectId: "project-id",
      connectionId: "7d5b0c56-1f0e-4f0a-9d65-7b9b8b2a3c11",
      environment: "prod",
      secretPath: "/",
      isAutoRotationEnabled: true,
      parameters: {
        groupId: GROUP_ID,
        serviceAccountId: SERVICE_ACCOUNT_ID,
        name: "ci-token",
        scopes: [GitLabTokenScope.Api]
      },
      secretsMapping: { tokenId: "GITLAB_TOKEN_ID", token: "GITLAB_TOKEN" }
    };

    expect(
      CreateGitLabServiceAccountTokenRotationSchema.safeParse({
        ...input,
        rotationInterval: GITLAB_TOKEN_MAX_ROTATION_INTERVAL_DAYS
      }).success
    ).toBe(true);

    const result = CreateGitLabServiceAccountTokenRotationSchema.safeParse({
      ...input,
      rotationInterval: GITLAB_TOKEN_MAX_ROTATION_INTERVAL_DAYS + 1
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]).toMatchObject({
      path: ["rotationInterval"],
      message:
        "GitLab tokens can expire at most 365 days after they are created, so the rotation interval cannot exceed 180 days."
    });

    const fractional = CreateGitLabServiceAccountTokenRotationSchema.safeParse({ ...input, rotationInterval: 1.5 });
    expect(fractional.success).toBe(false);
    expect(fractional.error?.issues[0]).toMatchObject({
      path: ["rotationInterval"],
      message: "The rotation interval must be a whole number of days"
    });
  });
});

describe("GitLab ID input", () => {
  it("strips leading zeros so an ID matches the one GitLab returns", () => {
    const result = CreateGitLabServiceAccountTokenRotationSchema.parse({
      name: "gitlab-rotation",
      projectId: "project-id",
      connectionId: "7d5b0c56-1f0e-4f0a-9d65-7b9b8b2a3c11",
      environment: "prod",
      secretPath: "/",
      isAutoRotationEnabled: true,
      rotationInterval: 30,
      parameters: {
        groupId: " 0034 ",
        serviceAccountId: "012",
        name: "ci-token",
        scopes: [GitLabTokenScope.Api]
      },
      secretsMapping: { tokenId: "GITLAB_TOKEN_ID", token: "GITLAB_TOKEN" }
    });

    expect(result.parameters).toMatchObject({ groupId: "34", serviceAccountId: "12" });
  });
});
