import { beforeEach, describe, expect, type Mock, test, vi } from "vitest";

import { TDynamicSecretOauthConnections } from "@app/db/schemas";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";

import { DynamicSecretStatus } from "../dynamic-secret/dynamic-secret-types";
import { DynamicSecretProviders, OAuth2ClientAuthMethod, OAuth2GrantType } from "../dynamic-secret/providers/models";
import { dynamicSecretOAuthConnectionServiceFactory } from "./dynamic-secret-oauth-connection-service";
import {
  DynamicSecretOAuthConnectionStatus,
  OAUTH_CONNECTION_REQUIRED_ERROR_NAME,
  TDynamicSecretOAuthConnectionSecrets,
  TUserTokenRefreshResult,
  USER_REAUTHORIZATION_REQUIRED_ERROR_NAME
} from "./dynamic-secret-oauth-connection-types";

const { exchangeMock, revokeMock } = vi.hoisted(() => ({ exchangeMock: vi.fn(), revokeMock: vi.fn() }));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ isDevelopmentMode: false, SITE_URL: "https://app.example.com" })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  sanitizeUrlForLog: (url: string) => url
}));

vi.mock("@app/ee/services/dynamic-secret/providers/oauth2", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/ee/services/dynamic-secret/providers/oauth2")>()),
  exchangeOAuth2AuthorizationCode: exchangeMock,
  revokeOAuth2Token: revokeMock
}));

const HOUR_MS = 3_600_000;
const ALICE = { type: ActorType.USER, id: "user-alice" } as const;
const BOB = { type: ActorType.USER, id: "user-bob" } as const;

const providerInputs = {
  grantType: OAuth2GrantType.AuthorizationCode,
  authorizationUrl: "https://linear.app/oauth/authorize",
  tokenUrl: "https://api.linear.app/oauth/token",
  revocationUrl: "https://api.linear.app/oauth/revoke",
  clientId: "client-1",
  clientAuth: { method: OAuth2ClientAuthMethod.ClientSecretPost, clientSecret: "secret-1" },
  scope: "read write",
  extraParams: []
};

const dynamicSecret = {
  id: "ds-1",
  name: "linear",
  type: DynamicSecretProviders.OAuth2,
  folderId: "folder-1",
  metadata: [],
  encryptedInput: Buffer.from(JSON.stringify(providerInputs))
};

const seal = (secrets: TDynamicSecretOAuthConnectionSecrets) => Buffer.from(JSON.stringify(secrets));
const unseal = (row: TDynamicSecretOauthConnections) =>
  JSON.parse(row.encryptedCredentials.toString()) as TDynamicSecretOAuthConnectionSecrets;

const actorContext = (principal: { type: ActorType; id: string }) => ({ principal, org: { id: "org-1" } }) as never;

const location = { projectSlug: "proj", environmentSlug: "prod", path: "/", name: "linear" };

const createService = (initial: Partial<TDynamicSecretOauthConnections> | null = {}) => {
  const rows = new Map<string, TDynamicSecretOauthConnections>();
  if (initial) {
    const row = {
      id: "conn-1",
      dynamicSecretId: dynamicSecret.id,
      userId: ALICE.id,
      identityId: null,
      encryptedCredentials: seal({ accessToken: "access-1", refreshToken: "refresh-1", tokenType: "Bearer" }),
      grantedScope: "read write",
      accessTokenExpiresAt: new Date(Date.now() + HOUR_MS),
      status: DynamicSecretOAuthConnectionStatus.Active,
      statusDetails: null,
      lastRefreshedAt: null,
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...initial
    };
    rows.set(row.id, row);
  }

  const dal = {
    findByOwner: vi.fn(async (dynamicSecretId: string, owner: { type: ActorType; id: string }) =>
      [...rows.values()].find(
        (r) =>
          r.dynamicSecretId === dynamicSecretId &&
          (owner.type === ActorType.USER ? r.userId === owner.id : r.identityId === owner.id)
      )
    ),
    updateIfVersion: vi.fn(
      async (id: string, expectedVersion: number, data: Partial<TDynamicSecretOauthConnections>) => {
        const row = rows.get(id);
        if (!row || row.version !== expectedVersion) return undefined;
        const updated = { ...row, ...data, version: row.version + 1 };
        rows.set(id, updated);
        return updated;
      }
    ),
    findOne: vi.fn(async ({ id, userId }: { id: string; userId?: string }) => {
      const row = rows.get(id);
      return row && (userId === undefined || row.userId === userId) ? row : undefined;
    }),
    listWithOwners: vi.fn(async (dynamicSecretId: string, { owner }: { owner?: { id: string } }) => {
      const connections = [...rows.values()]
        .filter((r) => r.dynamicSecretId === dynamicSecretId && (!owner || r.userId === owner.id))
        .map((r) => ({ ...r, ownerName: r.userId ?? "", activeLeaseCount: 0 }));
      return { connections, totalCount: connections.length };
    }),
    findAllForDynamicSecret: vi.fn(async (dynamicSecretId: string) =>
      [...rows.values()].filter((r) => r.dynamicSecretId === dynamicSecretId)
    ),
    deleteLeasesForConnection: vi.fn(async () => ["lease-1", "lease-2"]),
    deleteById: vi.fn(async (id: string) => rows.delete(id)),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
    isDynamicSecretDeletingForShare: vi.fn(async () => false),
    upsertForOwner: vi.fn(
      async ({
        owner,
        ...data
      }: Pick<
        TDynamicSecretOauthConnections,
        "dynamicSecretId" | "encryptedCredentials" | "accessTokenExpiresAt" | "grantedScope"
      > & { owner: { type: ActorType; id: string } }) => {
        const existing = [...rows.values()].find(
          (r) => r.dynamicSecretId === data.dynamicSecretId && r.userId === owner.id
        );
        const row = {
          ...(existing ?? {
            id: `conn-${rows.size + 1}`,
            userId: owner.id,
            identityId: null,
            createdAt: new Date(),
            lastRefreshedAt: null
          }),
          ...data,
          status: DynamicSecretOAuthConnectionStatus.Active,
          statusDetails: null,
          version: existing ? existing.version + 1 : 1,
          updatedAt: new Date()
        } as TDynamicSecretOauthConnections;
        rows.set(row.id, row);
        return row;
      }
    )
  };

  // a real mutex, so concurrent calls queue the way they do on the Redis lock
  let held: Promise<void> = Promise.resolve();
  const redis = new Map<string, string>();
  const keyStore = {
    acquireLock: vi.fn(async () => {
      let release!: () => void;
      const previous = held;
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      return { release: async () => release() };
    }),
    setItemWithExpiry: vi.fn(async (key: string, _ttl: number, value: string) => {
      redis.set(key, value);
      return "OK";
    }),
    getItemPrimary: vi.fn(async (key: string) => redis.get(key) ?? null),
    deleteItem: vi.fn(async (key: string) => (redis.delete(key) ? 1 : 0))
  };

  const permission = { assert: vi.fn(), can: vi.fn<(rule: { action: string }) => boolean>(() => true) };
  const folderLocation = { environmentSlug: "prod", path: "/" };
  const dynamicSecretDAL = { findOne: vi.fn(async (): Promise<Record<string, unknown>> => dynamicSecret) };

  const service = dynamicSecretOAuthConnectionServiceFactory({
    dynamicSecretOAuthConnectionDAL: dal as never,
    dynamicSecretDAL: dynamicSecretDAL as never,
    folderDAL: {
      findBySecretPath: vi.fn(async () => ({ id: "folder-1" })),
      findSecretPathByFolderIds: vi.fn(async () => [folderLocation])
    } as never,
    projectDAL: { findProjectBySlug: vi.fn(async () => ({ id: "proj-1" })) } as never,
    secretsPermissionService: { getSecretsPermission: vi.fn(async () => ({ permission })) } as never,
    licenseService: new FakeLicenseService().setPlan("org-1", { dynamicSecret: true }),
    kmsDataKeyService: {
      createCipherPairWithDataKey: vi.fn(async () => ({
        encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }),
        decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
      }))
    } as never,
    keyStore: keyStore as never
  });

  return { service, rows, dal, dynamicSecretDAL, keyStore, redis, permission, folderLocation };
};

const refreshed = (accessToken: string, extra: Partial<TUserTokenRefreshResult> = {}): TUserTokenRefreshResult =>
  ({
    status: "refreshed",
    accessToken,
    requestedAt: Date.now(),
    expiresAt: Date.now() + HOUR_MS,
    ...extra
  }) as TUserTokenRefreshResult;

const issue = (
  service: ReturnType<typeof createService>["service"],
  refresh: ReturnType<typeof vi.fn>,
  { leaseMs = 300_000, owner = ALICE as { type: ActorType; id: string }, scope = "read write" } = {}
) =>
  service.issueAccessToken({
    dynamicSecret,
    projectId: "proj-1",
    owner,
    scope,
    leaseEndsAt: Date.now() + leaseMs,
    refresh: refresh as never
  });

describe("dynamicSecretOAuthConnectionService.issueAccessToken", () => {
  let refresh: Mock<(refreshToken: string) => Promise<TUserTokenRefreshResult>>;

  beforeEach(() => {
    refresh = vi.fn<(refreshToken: string) => Promise<TUserTokenRefreshResult>>();
  });

  test("returns the caller's stored access token while it outlives the lease", async () => {
    const { service, keyStore } = createService();

    await expect(issue(service, refresh)).resolves.toMatchObject({
      connectionId: "conn-1",
      accessToken: "access-1",
      tokenType: "Bearer"
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(keyStore.acquireLock).not.toHaveBeenCalled();
  });

  test("never returns another user's token", async () => {
    const { service } = createService();

    const error = await issue(service, refresh, { owner: BOB }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as BadRequestError).name).toBe(OAUTH_CONNECTION_REQUIRED_ERROR_NAME);
  });

  test("tells a machine identity it can't connect yet", async () => {
    const { service } = createService();

    await expect(issue(service, refresh, { owner: { type: ActorType.IDENTITY, id: "identity-1" } })).rejects.toThrow(
      "Machine identities can't connect"
    );
  });

  test("refreshes when the access token would expire before the lease ends, and stores the rotated refresh token", async () => {
    const { service, rows } = createService({ accessTokenExpiresAt: new Date(Date.now() + 60_000) });
    refresh.mockResolvedValueOnce(refreshed("access-2", { refreshToken: "refresh-2" }));

    await expect(issue(service, refresh)).resolves.toMatchObject({ accessToken: "access-2" });

    expect(refresh).toHaveBeenCalledWith("refresh-1");
    const row = rows.get("conn-1")!;
    expect(unseal(row)).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2", tokenType: "Bearer" });
    expect(row.lastRefreshedAt).toBeInstanceOf(Date);
    expect(row.version).toBe(2);
  });

  test("keeps the old refresh token when the server doesn't issue a new one", async () => {
    const { service, rows } = createService({ accessTokenExpiresAt: null });
    refresh.mockResolvedValueOnce(refreshed("access-2"));

    await issue(service, refresh);

    expect(unseal(rows.get("conn-1")!).refreshToken).toBe("refresh-1");
  });

  test("refreshes once when two leases need a new token at the same time", async () => {
    const { service } = createService({ accessTokenExpiresAt: new Date(Date.now() - 1000) });
    refresh.mockImplementation(async () => refreshed("access-2", { refreshToken: "refresh-2" }));

    const [first, second] = await Promise.all([issue(service, refresh), issue(service, refresh)]);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(first.accessToken).toBe("access-2");
    expect(second.accessToken).toBe("access-2");
  });

  test("marks the connection for reauthorization when the server rejects the refresh token, and stops refreshing", async () => {
    const { service, rows } = createService({ accessTokenExpiresAt: new Date(Date.now() - 1000) });
    refresh.mockResolvedValueOnce({ status: "rejected", reason: "The server rejected the stored refresh token." });

    const error = await issue(service, refresh).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as BadRequestError).name).toBe(USER_REAUTHORIZATION_REQUIRED_ERROR_NAME);
    expect(rows.get("conn-1")).toMatchObject({
      status: DynamicSecretOAuthConnectionStatus.ReauthorizationRequired,
      statusDetails: "The server rejected the stored refresh token."
    });

    await expect(issue(service, refresh)).rejects.toThrow("needs to be renewed");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  test("asks the user to connect again when the dynamic secret's scopes changed", async () => {
    const { service } = createService();

    const error = await issue(service, refresh, { scope: "read write admin" }).catch((err: unknown) => err);
    expect((error as BadRequestError).name).toBe(USER_REAUTHORIZATION_REQUIRED_ERROR_NAME);
    expect((error as BadRequestError).details).toEqual({
      reason: "The scopes of this dynamic secret changed after the account was connected."
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  test("doesn't ask the user to connect again when only the order of the scopes changed", async () => {
    const { service } = createService();

    await expect(issue(service, refresh, { scope: "write read" })).resolves.toMatchObject({ accessToken: "access-1" });
  });

  test("keeps tokens from a reconnect that happened while a refresh was in flight", async () => {
    const { service, rows } = createService({ accessTokenExpiresAt: new Date(Date.now() - 1000) });
    refresh.mockImplementationOnce(async () => {
      const row = rows.get("conn-1")!;
      rows.set("conn-1", {
        ...row,
        encryptedCredentials: seal({ accessToken: "from-reconnect", refreshToken: "refresh-reconnect" }),
        accessTokenExpiresAt: new Date(Date.now() + HOUR_MS),
        version: row.version + 1
      });
      return refreshed("from-refresh", { refreshToken: "refresh-2" });
    });

    await expect(issue(service, refresh)).resolves.toMatchObject({ accessToken: "from-reconnect" });
    expect(unseal(rows.get("conn-1")!).refreshToken).toBe("refresh-reconnect");
  });
});

describe("dynamicSecretOAuthConnectionService connect flow", () => {
  beforeEach(() => {
    exchangeMock.mockReset();
    exchangeMock.mockResolvedValue({
      accessToken: "access-new",
      refreshToken: "refresh-new",
      tokenType: "Bearer",
      requestedAt: Date.now(),
      expiresAt: Date.now() + HOUR_MS
    });
  });

  const start = async (ctx: ReturnType<typeof createService>, principal = ALICE) => {
    const { authorizationUrl } = await ctx.service.startAuthorization({
      ...location,
      actor: actorContext(principal)
    });
    const url = new URL(authorizationUrl);
    return { url, state: url.searchParams.get("state")! };
  };

  test("sends the user to the consent screen with PKCE and the configured scopes", async () => {
    const ctx = createService(null);
    const { url } = await start(ctx);

    expect(`${url.origin}${url.pathname}`).toBe(providerInputs.authorizationUrl);
    expect(url.searchParams.get("client_id")).toBe("client-1");
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.example.com/dynamic-secrets/oauth/callback");
    expect(url.searchParams.get("scope")).toBe("read write");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
  });

  test("refuses to start a connection for a machine identity", async () => {
    const ctx = createService(null);
    await expect(start(ctx, { type: ActorType.IDENTITY, id: "identity-1" } as never)).rejects.toThrow(
      "Only users can connect"
    );
  });

  test("stores the exchanged tokens on the caller's connection with the scopes they approved", async () => {
    const ctx = createService(null);
    const { state } = await start(ctx);

    const { connection, isReconnected } = await ctx.service.completeAuthorization({
      actor: actorContext(ALICE),
      state,
      code: "code-1"
    });

    expect(isReconnected).toBe(false);
    expect(connection).toMatchObject({ userId: ALICE.id, grantedScope: "read write" });
    expect(unseal(connection)).toMatchObject({ accessToken: "access-new", refreshToken: "refresh-new" });
    expect(exchangeMock).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: "client-1" }),
      expect.objectContaining({ code: "code-1", redirectUri: "https://app.example.com/dynamic-secrets/oauth/callback" })
    );
  });

  test("a reconnect replaces the tokens on the same connection", async () => {
    const ctx = createService({ status: DynamicSecretOAuthConnectionStatus.ReauthorizationRequired });
    const { state } = await start(ctx);

    const { connection, isReconnected } = await ctx.service.completeAuthorization({
      actor: actorContext(ALICE),
      state,
      code: "code-1"
    });

    expect(isReconnected).toBe(true);
    expect(connection).toMatchObject({ id: "conn-1", status: DynamicSecretOAuthConnectionStatus.Active });
  });

  test("only the user who started the connection can finish it", async () => {
    const ctx = createService(null);
    const { state } = await start(ctx);

    await expect(
      ctx.service.completeAuthorization({ actor: actorContext(BOB), state, code: "code-1" })
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(exchangeMock).not.toHaveBeenCalled();

    await expect(
      ctx.service.completeAuthorization({ actor: actorContext(ALICE), state, code: "code-1" })
    ).resolves.toBeTruthy();
  });

  test("refuses a state that doesn't match", async () => {
    const ctx = createService(null);
    const { state } = await start(ctx);
    const [authorizationId] = state.split(".");

    await expect(
      ctx.service.completeAuthorization({ actor: actorContext(ALICE), state: `${authorizationId}.forged`, code: "c" })
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("a connection attempt can be completed only once", async () => {
    const ctx = createService(null);
    const { state } = await start(ctx);

    await ctx.service.completeAuthorization({ actor: actorContext(ALICE), state, code: "code-1" });
    await expect(
      ctx.service.completeAuthorization({ actor: actorContext(ALICE), state, code: "code-1" })
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(exchangeMock).toHaveBeenCalledTimes(1);
  });

  test("reports the provider's refusal without exchanging anything", async () => {
    const ctx = createService(null);
    const { state } = await start(ctx);

    await expect(
      ctx.service.completeAuthorization({
        actor: actorContext(ALICE),
        state,
        error: "access_denied",
        errorDescription: "The user denied access"
      })
    ).rejects.toThrow("access_denied: The user denied access");
    expect(exchangeMock).not.toHaveBeenCalled();
  });
});

describe("dynamicSecretOAuthConnectionService.completeAuthorization folder check", () => {
  beforeEach(() => {
    exchangeMock.mockReset();
    exchangeMock.mockResolvedValue({
      accessToken: "access-new",
      refreshToken: "refresh-new",
      requestedAt: Date.now(),
      expiresAt: Date.now() + HOUR_MS
    });
  });

  test("checks lease permission where the dynamic secret is now, not where it was when connecting started", async () => {
    const ctx = createService(null);
    const { authorizationUrl } = await ctx.service.startAuthorization({ ...location, actor: actorContext(ALICE) });
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    ctx.folderLocation.path = "/renamed";

    const result = await ctx.service.completeAuthorization({ actor: actorContext(ALICE), state, code: "code-1" });

    const [{ fields }] = ctx.permission.assert.mock.lastCall as [{ fields: Record<string, unknown> }];
    expect(fields).toMatchObject({ secretPath: "/renamed", environment: "prod" });
    expect(result.secretPath).toBe("/renamed");
  });
});

describe("dynamicSecretOAuthConnectionService when the dynamic secret changes during a connect or refresh", () => {
  beforeEach(() => {
    exchangeMock.mockReset();
    exchangeMock.mockResolvedValue({
      accessToken: "access-new",
      refreshToken: "refresh-new",
      requestedAt: Date.now(),
      expiresAt: Date.now() + HOUR_MS
    });
  });

  const startConnecting = async (ctx: ReturnType<typeof createService>) => {
    const { authorizationUrl } = await ctx.service.startAuthorization({ ...location, actor: actorContext(ALICE) });
    return new URL(authorizationUrl).searchParams.get("state")!;
  };

  test.each([
    ["token URL", { tokenUrl: "https://attacker.example.com/token" }],
    ["revocation URL", { revocationUrl: "https://attacker.example.com/revoke" }]
  ])("doesn't connect when the %s changed while the user was signing in", async (_, edit) => {
    const ctx = createService(null);
    const state = await startConnecting(ctx);
    ctx.dynamicSecretDAL.findOne.mockResolvedValue({
      ...dynamicSecret,
      encryptedInput: Buffer.from(JSON.stringify({ ...providerInputs, ...edit }))
    });

    await expect(
      ctx.service.completeAuthorization({ actor: actorContext(ALICE), state, code: "code-1" })
    ).rejects.toThrow("changed while you were signing in");
    expect(exchangeMock).not.toHaveBeenCalled();
    expect(ctx.rows.size).toBe(0);
  });

  test("refuses to start connecting while the dynamic secret is being deleted", async () => {
    const ctx = createService(null);
    ctx.dynamicSecretDAL.findOne.mockResolvedValue({ ...dynamicSecret, status: DynamicSecretStatus.Deleting });

    await expect(startConnecting(ctx)).rejects.toThrow("is being deleted");
  });

  test("doesn't store a connection that finishes after the dynamic secret was marked for deletion", async () => {
    const ctx = createService(null);
    const state = await startConnecting(ctx);
    ctx.dal.isDynamicSecretDeletingForShare.mockResolvedValue(true);

    await expect(
      ctx.service.completeAuthorization({ actor: actorContext(ALICE), state, code: "code-1" })
    ).rejects.toThrow("is being deleted");
    expect(ctx.rows.size).toBe(0);
  });

  test("doesn't store a refreshed token once the dynamic secret was marked for deletion", async () => {
    const ctx = createService({ accessTokenExpiresAt: new Date(Date.now() + 60_000) });
    ctx.dal.isDynamicSecretDeletingForShare.mockResolvedValue(true);
    const refresh = vi.fn().mockResolvedValueOnce(refreshed("access-2", { refreshToken: "refresh-2" }));

    await expect(issue(ctx.service, refresh)).rejects.toThrow("is being deleted");
    expect(unseal(ctx.rows.get("conn-1")!)).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1" });
  });
});

describe("dynamicSecretOAuthConnectionService.deleteConnection", () => {
  beforeEach(() => {
    revokeMock.mockReset();
    revokeMock.mockResolvedValue(undefined);
  });

  test("revokes the latest refresh and access tokens, read again under the lock", async () => {
    const ctx = createService();
    // a refresh rotated the tokens after the first read
    ctx.dal.findOne.mockImplementationOnce(async () => ({
      ...ctx.rows.get("conn-1")!,
      encryptedCredentials: seal({ accessToken: "stale-access", refreshToken: "stale-refresh" })
    }));
    ctx.rows.set("conn-1", {
      ...ctx.rows.get("conn-1")!,
      encryptedCredentials: seal({ accessToken: "access-2", refreshToken: "refresh-2" })
    });

    const result = await ctx.service.deleteConnection({
      ...location,
      actor: actorContext(ALICE),
      connectionId: "conn-1"
    });

    expect(ctx.keyStore.acquireLock).toHaveBeenCalled();
    expect(revokeMock).toHaveBeenCalledWith(expect.anything(), "refresh-2", "refresh_token");
    expect(revokeMock).toHaveBeenCalledWith(expect.anything(), "access-2", "access_token");
    expect(revokeMock).not.toHaveBeenCalledWith(expect.anything(), "stale-refresh", expect.anything());
    expect(result).toMatchObject({ isRefreshTokenRevoked: true, isAccessTokenRevoked: true, endedLeaseCount: 2 });
    expect(ctx.rows.has("conn-1")).toBe(false);
  });

  test("still deletes the connection when the provider can't revoke, and says so", async () => {
    const ctx = createService();
    revokeMock.mockRejectedValue(new Error("unsupported_token_type"));

    const result = await ctx.service.deleteConnection({
      ...location,
      actor: actorContext(ALICE),
      connectionId: "conn-1"
    });

    expect(result).toMatchObject({ isRefreshTokenRevoked: false, isAccessTokenRevoked: false });
    expect(ctx.rows.has("conn-1")).toBe(false);
  });
});

describe("dynamicSecretOAuthConnectionService.revokeConnectionsOfDynamicSecret", () => {
  beforeEach(() => {
    revokeMock.mockReset();
    revokeMock.mockResolvedValue(undefined);
  });

  test("revokes every connected user's tokens", async () => {
    const ctx = createService();
    ctx.rows.set("conn-2", {
      ...ctx.rows.get("conn-1")!,
      id: "conn-2",
      userId: BOB.id,
      encryptedCredentials: seal({ accessToken: "bob-access", refreshToken: "bob-refresh" })
    });

    await ctx.service.revokeConnectionsOfDynamicSecret({ dynamicSecret, projectId: "proj-1" });

    expect(revokeMock).toHaveBeenCalledWith(expect.anything(), "refresh-1", "refresh_token");
    expect(revokeMock).toHaveBeenCalledWith(expect.anything(), "bob-refresh", "refresh_token");
    expect(revokeMock).toHaveBeenCalledWith(expect.anything(), "bob-access", "access_token");
  });

  test("does nothing when no one is connected", async () => {
    const ctx = createService(null);
    await ctx.service.revokeConnectionsOfDynamicSecret({ dynamicSecret, projectId: "proj-1" });
    expect(revokeMock).not.toHaveBeenCalled();
  });
});

describe("dynamicSecretOAuthConnectionService for someone who can't manage user credentials", () => {
  const withoutManage = (ctx: ReturnType<typeof createService>) =>
    ctx.permission.can.mockImplementation(({ action }) => action !== "manage-user-credentials");
  const twoUsers = () => {
    const ctx = createService();
    ctx.rows.set("conn-bob", { ...ctx.rows.get("conn-1")!, id: "conn-bob", userId: BOB.id });
    withoutManage(ctx);
    return ctx;
  };

  beforeEach(() => {
    revokeMock.mockReset();
    revokeMock.mockResolvedValue(undefined);
  });

  test("lists only their own connection", async () => {
    const ctx = twoUsers();

    const { connections, totalCount } = await ctx.service.listConnections({
      ...location,
      actor: actorContext(ALICE),
      offset: 0,
      limit: 20
    });

    expect(connections.map(({ id }) => id)).toEqual(["conn-1"]);
    expect(totalCount).toBe(1);
  });

  test("can delete their own connection", async () => {
    const ctx = twoUsers();

    await ctx.service.deleteConnection({ ...location, actor: actorContext(ALICE), connectionId: "conn-1" });

    expect(ctx.rows.has("conn-1")).toBe(false);
    expect(ctx.rows.has("conn-bob")).toBe(true);
  });

  test("can't see or delete another user's connection", async () => {
    const ctx = twoUsers();
    const request = { ...location, actor: actorContext(ALICE), connectionId: "conn-bob" };

    await expect(ctx.service.getConnection(request)).rejects.toThrow(NotFoundError);
    await expect(ctx.service.deleteConnection(request)).rejects.toThrow(NotFoundError);
    expect(revokeMock).not.toHaveBeenCalled();
    expect(ctx.rows.has("conn-bob")).toBe(true);
  });

  test("is refused when they can't lease either", async () => {
    const ctx = createService();
    ctx.permission.can.mockReturnValue(false);
    ctx.permission.assert.mockImplementation(() => {
      throw new Error("forbidden");
    });

    await expect(
      ctx.service.listConnections({ ...location, actor: actorContext(ALICE), offset: 0, limit: 20 })
    ).rejects.toThrow("forbidden");
    expect(ctx.permission.assert).toHaveBeenCalledWith(expect.objectContaining({ action: "manage-user-credentials" }));
  });
});
