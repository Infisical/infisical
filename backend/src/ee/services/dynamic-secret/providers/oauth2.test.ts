import { AxiosError, AxiosResponse } from "axios";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { TDynamicSecrets } from "@app/db/schemas";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";
import { safeRequest } from "@app/lib/validator";

import { DynamicSecretOAuth2Schema, OAuth2ClientAuthMethod, OAuth2GrantType } from "./models";
import { exchangeOAuth2AuthorizationCode, OAuth2Provider, refreshOAuth2UserToken, revokeOAuth2Token } from "./oauth2";

const { appConfig } = vi.hoisted(() => ({ appConfig: { isDevelopmentMode: false } }));

vi.mock("@app/lib/config/env", () => ({ getConfig: () => appConfig }));

vi.mock("@app/lib/logger", async () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  sanitizeUrlForLog: (
    await vi.importActual<typeof import("@app/lib/logger/sanitize-url")>("@app/lib/logger/sanitize-url")
  ).sanitizeUrlForLog
}));

// the crypto layer isn't initialised in the unit environment
vi.mock("@app/lib/crypto", async () => {
  const jwt = await vi.importActual<typeof import("jsonwebtoken")>("jsonwebtoken");
  return { crypto: { jwt: () => ({ decode: jwt.decode }) } };
});

vi.mock("@app/lib/validator", () => ({ safeRequest: { post: vi.fn() } }));

const mockedPost = vi.mocked(safeRequest.post);

const TOKEN_URL = "https://auth.example.com/oauth2/token";
const REVOCATION_URL = "https://auth.example.com/oauth2/revoke";

const baseInputs = {
  grantType: OAuth2GrantType.ClientCredentials,
  tokenUrl: TOKEN_URL,
  revocationUrl: REVOCATION_URL,
  clientId: "infisical-client",
  clientAuth: { method: OAuth2ClientAuthMethod.ClientSecretBasic, clientSecret: "super-secret-value" },
  extraParams: []
};

const metadata = { projectId: "proj-1" };

const mockedIssueAccessToken = vi.fn();
const mockedHasConnections = vi.fn<(dynamicSecretId: string) => Promise<boolean>>(async () => false);
const providerDeps = {
  dynamicSecretOAuthConnectionService: {
    issueAccessToken: mockedIssueAccessToken,
    hasConnections: mockedHasConnections
  }
};

beforeEach(() => {
  mockedHasConnections.mockReset();
  mockedHasConnections.mockResolvedValue(false);
});

const createArgs = (expireAt: number, inputs: object = baseInputs) => ({
  inputs,
  expireAt,
  identity: { name: "tester" },
  dynamicSecret: {} as TDynamicSecrets,
  metadata
});

const tokenResponse = (data: unknown) => ({ data }) as AxiosResponse;

const upstreamError = (status: number, data: unknown) =>
  new AxiosError(`Request failed with status code ${status}`, "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    data,
    statusText: "",
    headers: {},
    config: {} as AxiosResponse["config"]
  });

const jwtWithExp = (exp: number) =>
  [
    Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify({ sub: "client", exp })).toString("base64url"),
    ""
  ].join(".");

const decodeBasic = (header: unknown) => Buffer.from(String(header).replace("Basic ", ""), "base64").toString();

const callAt = (index: number) => {
  const [url, body, options] = mockedPost.mock.calls[index];
  return {
    url,
    body: new URLSearchParams(body as string),
    options: options as Record<string, unknown> & { headers: Record<string, string> }
  };
};

describe("OAuth 2.0 dynamic secret schema", () => {
  test("normalizes scope by splitting on whitespace and removing duplicates", () => {
    const parsed = DynamicSecretOAuth2Schema.parse({ ...baseInputs, scope: "  read   write\tread " });
    expect(parsed.scope).toBe("read write");
  });

  test("treats a blank scope as unset", () => {
    expect(DynamicSecretOAuth2Schema.parse({ ...baseInputs, scope: "   " }).scope).toBeUndefined();
  });

  test("rejects scope tokens with characters outside RFC 6749 section 3.3", () => {
    expect(() => DynamicSecretOAuth2Schema.parse({ ...baseInputs, scope: 'read "write"' })).toThrow(
      "Scope contains invalid characters"
    );
  });

  test.each(["grant_type", "scope", "client_id", "client_secret", "client_assertion", "Client_Assertion_Type"])(
    "rejects the reserved extra parameter %s",
    (key) => {
      expect(() => DynamicSecretOAuth2Schema.parse({ ...baseInputs, extraParams: [{ key, value: "x" }] })).toThrow(
        "can't be used as an extra parameter"
      );
    }
  );

  test("rejects duplicate and excessive extra parameters", () => {
    expect(() =>
      DynamicSecretOAuth2Schema.parse({
        ...baseInputs,
        extraParams: [
          { key: "audience", value: "a" },
          { key: "audience", value: "b" }
        ]
      })
    ).toThrow("set more than once");

    expect(() =>
      DynamicSecretOAuth2Schema.parse({
        ...baseInputs,
        extraParams: Array.from({ length: 21 }, (_, index) => ({ key: `param${index}`, value: "x" }))
      })
    ).toThrow("At most 20 extra parameters");
  });
});

describe("OAuth2Provider.validateProviderInputs", () => {
  beforeEach(() => {
    appConfig.isDevelopmentMode = false;
  });

  test("rejects http URLs outside development mode", async () => {
    await expect(
      OAuth2Provider(providerDeps).validateProviderInputs(
        { ...baseInputs, tokenUrl: "http://auth.example.com/token" },
        metadata
      )
    ).rejects.toThrow("Token URL must use https");
  });

  test("allows http URLs in development mode", async () => {
    appConfig.isDevelopmentMode = true;
    await expect(
      OAuth2Provider(providerDeps).validateProviderInputs(
        { ...baseInputs, revocationUrl: "http://localhost:8080/revoke" },
        metadata
      )
    ).resolves.toMatchObject({ revocationUrl: "http://localhost:8080/revoke" });
  });

  test("rejects a token URL change while leases are active", async () => {
    await expect(
      OAuth2Provider(providerDeps).validateProviderInputs(
        { ...baseInputs, tokenUrl: "https://other.example.com/token" },
        { ...metadata, previousInputs: baseInputs, hasActiveLeases: true }
      )
    ).rejects.toThrow("can't be changed while this dynamic secret has active leases");
  });

  test("rejects a client ID change while leases are active", async () => {
    await expect(
      OAuth2Provider(providerDeps).validateProviderInputs(
        { ...baseInputs, clientId: "rotated-client" },
        { ...metadata, previousInputs: baseInputs, hasActiveLeases: true }
      )
    ).rejects.toThrow("client ID can't be changed while this dynamic secret has active leases");
  });

  test("allows token URL and client ID changes when there are no leases", async () => {
    await expect(
      OAuth2Provider(providerDeps).validateProviderInputs(
        { ...baseInputs, tokenUrl: "https://other.example.com/token", clientId: "rotated-client" },
        { ...metadata, previousInputs: baseInputs, hasActiveLeases: false }
      )
    ).resolves.toBeDefined();
  });

  test("allows rotating the secret, auth method and revocation URL while leases are active", async () => {
    await expect(
      OAuth2Provider(providerDeps).validateProviderInputs(
        {
          ...baseInputs,
          revocationUrl: "https://auth.example.com/oauth2/v2/revoke",
          clientAuth: { method: OAuth2ClientAuthMethod.ClientSecretPost, clientSecret: "rotated-secret" }
        },
        { ...metadata, previousInputs: baseInputs, hasActiveLeases: true }
      )
    ).resolves.toBeDefined();
  });
});

describe("OAuth2Provider token request", () => {
  beforeEach(() => {
    mockedPost.mockReset();
    appConfig.isDevelopmentMode = false;
  });

  test("form-urlencodes client credentials before base64 encoding them", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse({ access_token: "opaque-access-token" }));

    await OAuth2Provider(providerDeps).create(
      createArgs(Date.now() + 60_000, {
        ...baseInputs,
        clientId: "my client",
        clientAuth: { method: OAuth2ClientAuthMethod.ClientSecretBasic, clientSecret: "p+s%:w" }
      })
    );

    expect(decodeBasic(callAt(0).options.headers.Authorization)).toBe("my+client:p%2Bs%25%3Aw");
  });

  test("sends client credentials in the body without an Authorization header for client_secret_post", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse({ access_token: "opaque-access-token" }));

    await OAuth2Provider(providerDeps).create(
      createArgs(Date.now() + 60_000, {
        ...baseInputs,
        clientAuth: { method: OAuth2ClientAuthMethod.ClientSecretPost, clientSecret: "p+s%:w" }
      })
    );

    const { body, options } = callAt(0);
    expect(Object.fromEntries(body)).toEqual({
      grant_type: "client_credentials",
      client_id: "infisical-client",
      client_secret: "p+s%:w"
    });
    expect(options.headers).not.toHaveProperty("Authorization");
  });

  test("sends grant_type, normalized scope and extra params with retries disabled", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse({ access_token: "opaque-access-token" }));

    await OAuth2Provider(providerDeps).create(
      createArgs(Date.now() + 60_000, {
        ...baseInputs,
        scope: "read write read",
        extraParams: [{ key: "audience", value: "https://api.example.com" }]
      })
    );

    const { url, body, options } = callAt(0);
    expect(url).toBe(TOKEN_URL);
    expect(Object.fromEntries(body)).toEqual({
      grant_type: "client_credentials",
      scope: "read write",
      audience: "https://api.example.com"
    });
    expect(body.has("client_secret")).toBe(false);
    expect(options.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(options["axios-retry"]).toEqual({ retries: 0 });
  });

  test("returns the token and derives EXPIRES_AT from expires_in", async () => {
    mockedPost.mockResolvedValueOnce(
      tokenResponse({ access_token: "opaque-access-token", token_type: "Bearer", expires_in: 3600, scope: "read" })
    );

    const before = Date.now();
    const { entityId, data } = await OAuth2Provider(providerDeps).create(createArgs(Date.now() + 60_000));

    expect(entityId).toHaveLength(32);
    const leaseData = data as Record<string, string>;
    expect(leaseData).toMatchObject({ ACCESS_TOKEN: "opaque-access-token", TOKEN_TYPE: "Bearer", SCOPE: "read" });
    const expiresAt = new Date(leaseData.EXPIRES_AT).getTime();
    expect(expiresAt).toBeGreaterThanOrEqual(before + 3_600_000 - 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
  });

  test("falls back to the JWT exp claim when expires_in is missing", async () => {
    const exp = Math.floor(Date.now() / 1000) + 1800;
    mockedPost.mockResolvedValueOnce(tokenResponse({ access_token: jwtWithExp(exp) }));

    const { data } = await OAuth2Provider(providerDeps).create(createArgs(Date.now() + 60_000));

    expect((data as Record<string, string>).EXPIRES_AT).toBe(new Date(exp * 1000).toISOString());
  });

  test("skips the TTL check when the lifetime is unknown", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse({ access_token: "opaque-access-token" }));

    const { data } = await OAuth2Provider(providerDeps).create(createArgs(Date.now() + 365 * 24 * 3_600_000));

    expect(data).not.toHaveProperty("EXPIRES_AT");
    expect(mockedPost).toHaveBeenCalledOnce();
  });

  test("accepts a lease TTL within the 60s clock skew tolerance", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse({ access_token: "opaque-access-token", expires_in: 3599 }));

    await expect(OAuth2Provider(providerDeps).create(createArgs(Date.now() + 3_600_000))).resolves.toBeDefined();
  });

  test("rejects a lease TTL longer than the token lifetime and revokes the token", async () => {
    mockedPost
      .mockResolvedValueOnce(tokenResponse({ access_token: "opaque-access-token", expires_in: 1800 }))
      .mockResolvedValueOnce(tokenResponse(""));

    await expect(OAuth2Provider(providerDeps).create(createArgs(Date.now() + 3_600_000))).rejects.toThrow(
      /lease TTL \(3600s\) is longer than the lifetime of the access tokens the authorization server issues \(1800s\)/
    );

    expect(mockedPost).toHaveBeenCalledTimes(2);
    const { url, body } = callAt(1);
    expect(url).toBe(REVOCATION_URL);
    expect(body.get("token")).toBe("opaque-access-token");
  });

  test("maps RFC 6749 token errors to a readable message without leaking credentials", async () => {
    mockedPost.mockRejectedValueOnce(
      upstreamError(401, {
        error: "invalid_client",
        error_description: "Client authentication failed for super-secret-value"
      })
    );

    const result = OAuth2Provider(providerDeps).create(createArgs(Date.now() + 60_000));

    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow(/rejected the token request: invalid_client: Client authentication failed/);
    await expect(result).rejects.not.toThrow(/super-secret-value/);
  });

  test("redacts a short client secret in its raw and form-encoded forms", async () => {
    mockedPost.mockRejectedValueOnce(
      upstreamError(401, { error: "invalid_client", error_description: "bad secret p+s (sent as p%2Bs)" })
    );

    const result = OAuth2Provider(providerDeps).create(
      createArgs(Date.now() + 60_000, {
        ...baseInputs,
        clientAuth: { method: OAuth2ClientAuthMethod.ClientSecretBasic, clientSecret: "p+s" }
      })
    );

    await expect(result).rejects.toThrow("bad secret [REDACTED] (sent as [REDACTED])");
  });

  test("rejects a token response without an access_token", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse({ token_type: "Bearer" }));

    await expect(OAuth2Provider(providerDeps).create(createArgs(Date.now() + 60_000))).rejects.toThrow(
      "without an access_token"
    );
  });

  test("reports an OAuth error sent with HTTP 200 as a rejected token request", async () => {
    mockedPost.mockResolvedValueOnce(
      tokenResponse({ error: "incorrect_client_credentials", error_description: "The client_id is incorrect" })
    );

    await expect(OAuth2Provider(providerDeps).create(createArgs(Date.now() + 60_000))).rejects.toThrow(
      "rejected the token request: incorrect_client_credentials: The client_id is incorrect"
    );
  });
});

describe("OAuth2Provider.revoke", () => {
  beforeEach(() => {
    mockedPost.mockReset();
  });

  test("posts the stored token to the revocation endpoint with an access_token hint", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse(""));

    await OAuth2Provider(providerDeps).revoke(baseInputs, "entity-1", {
      ...metadata,
      leaseData: { ACCESS_TOKEN: "stored-token" }
    });

    const { url, body, options } = callAt(0);
    expect(url).toBe(REVOCATION_URL);
    expect(Object.fromEntries(body)).toEqual({ token: "stored-token", token_type_hint: "access_token" });
    expect(decodeBasic(options.headers.Authorization)).toBe("infisical-client:super-secret-value");
    expect(options).not.toHaveProperty("axios-retry");
  });

  test("authenticates the revocation request the same way as the token request for client_secret_post", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse(""));

    await OAuth2Provider(providerDeps).revoke(
      { ...baseInputs, clientAuth: { method: OAuth2ClientAuthMethod.ClientSecretPost, clientSecret: "post-secret" } },
      "entity-1",
      { ...metadata, leaseData: { ACCESS_TOKEN: "stored-token" } }
    );

    const { body, options } = callAt(0);
    expect(Object.fromEntries(body)).toEqual({
      token: "stored-token",
      token_type_hint: "access_token",
      client_id: "infisical-client",
      client_secret: "post-secret"
    });
    expect(options.headers).not.toHaveProperty("Authorization");
  });

  test("redacts a client_secret_post secret from revocation errors", async () => {
    mockedPost.mockRejectedValueOnce(
      upstreamError(401, { error: "invalid_client", error_description: "unknown secret post-secret-value" })
    );

    const result = OAuth2Provider(providerDeps).revoke(
      {
        ...baseInputs,
        clientAuth: { method: OAuth2ClientAuthMethod.ClientSecretPost, clientSecret: "post-secret-value" }
      },
      "entity-1",
      { ...metadata, leaseData: { ACCESS_TOKEN: "stored-token" } }
    );

    await expect(result).rejects.toThrow("[REDACTED]");
    await expect(result).rejects.not.toThrow("post-secret-value");
  });

  test("rejects an unknown client auth method", async () => {
    await expect(
      OAuth2Provider(providerDeps).revoke(
        { ...baseInputs, clientAuth: { method: "private_key_jwt", privateKey: "key" } },
        "entity-1",
        { ...metadata, leaseData: { ACCESS_TOKEN: "stored-token" } }
      )
    ).rejects.toThrow();
    expect(mockedPost).not.toHaveBeenCalled();
  });

  test("throws a readable error when the lease has no stored token", async () => {
    await expect(OAuth2Provider(providerDeps).revoke(baseInputs, "entity-1", metadata)).rejects.toThrow(
      "This lease has no stored access token"
    );
    expect(mockedPost).not.toHaveBeenCalled();
  });

  test("redacts the access token from revocation errors", async () => {
    const accessToken = jwtWithExp(Math.floor(Date.now() / 1000) + 60);
    mockedPost.mockRejectedValueOnce(
      upstreamError(400, { error: "invalid_request", error_description: `bad token ${accessToken}` })
    );

    const result = OAuth2Provider(providerDeps).revoke(baseInputs, "entity-1", {
      ...metadata,
      leaseData: { ACCESS_TOKEN: accessToken }
    });

    await expect(result).rejects.toThrow("[REDACTED]");
    await expect(result).rejects.not.toThrow(accessToken);
  });
});

describe("OAuth2Provider.validateConnection", () => {
  beforeEach(() => {
    mockedPost.mockReset();
  });

  test("issues a test token, checks the TTLs and revokes it", async () => {
    mockedPost
      .mockResolvedValueOnce(tokenResponse({ access_token: "test-token", expires_in: 3600 }))
      .mockResolvedValueOnce(tokenResponse(""));

    await expect(
      OAuth2Provider(providerDeps).validateConnection(baseInputs, { ...metadata, defaultTTL: "30m", maxTTL: "1h" })
    ).resolves.toBe(true);

    expect(callAt(1).url).toBe(REVOCATION_URL);
    expect(callAt(1).body.get("token")).toBe("test-token");
  });

  test("rejects a max TTL longer than the token lifetime", async () => {
    mockedPost
      .mockResolvedValueOnce(tokenResponse({ access_token: "test-token", expires_in: 3600 }))
      .mockResolvedValueOnce(tokenResponse(""));

    await expect(
      OAuth2Provider(providerDeps).validateConnection(baseInputs, { ...metadata, defaultTTL: "30m", maxTTL: "2h" })
    ).rejects.toThrow(/max TTL \(7200s\)/);
    expect(callAt(1).url).toBe(REVOCATION_URL);
  });

  test("rejects authorization servers that can't revoke access tokens", async () => {
    mockedPost
      .mockResolvedValueOnce(tokenResponse({ access_token: "test-token", expires_in: 3600 }))
      .mockRejectedValueOnce(upstreamError(400, { error: "unsupported_token_type" }));

    await expect(
      OAuth2Provider(providerDeps).validateConnection(baseInputs, { ...metadata, defaultTTL: "30m" })
    ).rejects.toThrow(/couldn't revoke it.*doesn't support revoking access tokens \(unsupported_token_type\)/);
  });
});

describe("OAuth2Provider.renew", () => {
  test("is not supported", async () => {
    await expect(OAuth2Provider(providerDeps).renew(baseInputs, "entity-1", Date.now(), metadata)).rejects.toThrow(
      "OAuth 2.0 access tokens can't be extended"
    );
  });
});

const userInputs = {
  ...baseInputs,
  grantType: OAuth2GrantType.AuthorizationCode,
  authorizationUrl: "https://auth.example.com/oauth2/authorize"
};

const ALICE = { type: ActorType.USER, id: "user-alice" };

const userLeaseArgs = (expireAt: number, config?: object) => ({
  ...createArgs(expireAt, userInputs),
  dynamicSecret: { id: "ds-1", name: "linear" } as TDynamicSecrets,
  metadata: { ...metadata, actor: ALICE },
  config
});

describe("OAuth2Provider with the authorization code grant", () => {
  beforeEach(() => {
    mockedPost.mockReset();
    mockedIssueAccessToken.mockReset();
    appConfig.isDevelopmentMode = false;
  });

  test("accepts the authorization code grant type", () => {
    expect(DynamicSecretOAuth2Schema.parse(userInputs).grantType).toBe(OAuth2GrantType.AuthorizationCode);
  });

  test("skips the connection test, since no user has authorized yet", async () => {
    await expect(
      OAuth2Provider(providerDeps).validateConnection(userInputs, { ...metadata, defaultTTL: "1h" })
    ).resolves.toBe(true);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  test("requires an https authorization URL", async () => {
    await expect(
      OAuth2Provider(providerDeps).validateProviderInputs(
        { ...userInputs, authorizationUrl: "http://auth.example.com/authorize" },
        metadata
      )
    ).rejects.toThrow("Authorization URL must use https");
    expect(() => DynamicSecretOAuth2Schema.parse({ ...userInputs, authorizationUrl: undefined })).toThrow();
  });

  test("blocks changing the grant type, token URL or client ID while users are connected", async () => {
    const provider = OAuth2Provider(providerDeps);
    mockedHasConnections.mockResolvedValue(true);
    const withConnections = { ...metadata, previousInputs: userInputs, dynamicSecretId: "ds-1" };

    await expect(provider.validateProviderInputs(baseInputs, withConnections)).rejects.toThrow(
      "grant type can't be changed while this dynamic secret has connected users"
    );
    await expect(
      provider.validateProviderInputs({ ...userInputs, tokenUrl: "https://other.example.com/token" }, withConnections)
    ).rejects.toThrow("Delete the users' connections first");
    await expect(
      provider.validateProviderInputs({ ...userInputs, clientId: "other-client" }, withConnections)
    ).rejects.toThrow("client ID can't be changed while this dynamic secret has connected users");
  });

  test("blocks changing the revocation URL while users are connected, but not for leases alone", async () => {
    const provider = OAuth2Provider(providerDeps);
    const revocationUrl = "https://attacker.example.com/revoke";

    mockedHasConnections.mockResolvedValueOnce(true);
    await expect(
      provider.validateProviderInputs(
        { ...userInputs, revocationUrl },
        { ...metadata, previousInputs: userInputs, dynamicSecretId: "ds-1" }
      )
    ).rejects.toThrow("revocation URL can't be changed while users are connected");
    expect(mockedHasConnections).toHaveBeenCalledWith("ds-1");
    await expect(
      provider.validateProviderInputs(
        { ...baseInputs, revocationUrl },
        { ...metadata, previousInputs: baseInputs, hasActiveLeases: true, dynamicSecretId: "ds-1" }
      )
    ).resolves.toMatchObject({ revocationUrl });
  });

  test("returns the caller's access token and records which connection the lease came from", async () => {
    const leaseEndsAt = Date.now() + 300_000;
    mockedIssueAccessToken.mockResolvedValueOnce({
      connectionId: "conn-1",
      accessToken: "user-access-token",
      tokenType: "Bearer",
      scope: "calendar.read",
      requestedAt: Date.now(),
      expiresAt: Date.now() + 3_600_000
    });

    const { data, config } = await OAuth2Provider(providerDeps).create(
      userLeaseArgs(leaseEndsAt, { connectionId: "sent-by-caller" })
    );

    expect(data).toMatchObject({ ACCESS_TOKEN: "user-access-token", TOKEN_TYPE: "Bearer", SCOPE: "calendar.read" });
    expect(config).toEqual({ connectionId: "conn-1" });
    expect(mockedIssueAccessToken).toHaveBeenCalledWith(
      expect.objectContaining({ owner: ALICE, leaseEndsAt, projectId: "proj-1" })
    );
    expect(mockedPost).not.toHaveBeenCalled();
  });

  test("rejects a lease TTL longer than the tokens the server issues", async () => {
    const now = Date.now();
    mockedIssueAccessToken.mockResolvedValueOnce({
      accessToken: "user-access-token",
      requestedAt: now,
      expiresAt: now + 3_600_000
    });

    await expect(OAuth2Provider(providerDeps).create(userLeaseArgs(now + 7_200_000))).rejects.toThrow(
      /lease TTL \(7200s\) is longer than the lifetime/
    );
  });

  test("hands the issuer a refresh function bound to the dynamic secret's client", async () => {
    mockedIssueAccessToken.mockImplementationOnce(
      async ({ refresh }: { refresh: (refreshToken: string) => Promise<unknown> }) => {
        await refresh("stored-refresh-token");
        return { accessToken: "new-access-token", requestedAt: Date.now(), expiresAt: null };
      }
    );
    mockedPost.mockResolvedValueOnce(tokenResponse({ access_token: "new-access-token", expires_in: 3600 }));

    await OAuth2Provider(providerDeps).create(userLeaseArgs(Date.now() + 60_000));

    const { url, body } = callAt(0);
    expect(url).toBe(TOKEN_URL);
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("stored-refresh-token");
  });

  test("never revokes anything when a user lease ends", async () => {
    await expect(
      OAuth2Provider(providerDeps).revoke(userInputs, "entity-1", {
        ...metadata,
        leaseData: { ACCESS_TOKEN: "shared-token" }
      })
    ).resolves.toEqual({ entityId: "entity-1" });
    expect(mockedPost).not.toHaveBeenCalled();
  });
});

describe("refreshOAuth2UserToken", () => {
  const providerInputs = DynamicSecretOAuth2Schema.parse({
    ...userInputs,
    scope: "calendar.read",
    extraParams: [{ key: "audience", value: "calendar-api" }]
  });

  beforeEach(() => {
    mockedPost.mockReset();
  });

  test("sends the refresh token with client authentication, scope and extra params, without retries", async () => {
    mockedPost.mockResolvedValueOnce(
      tokenResponse({ access_token: "new-access", refresh_token: "rotated-refresh", expires_in: 3600 })
    );

    const result = await refreshOAuth2UserToken(providerInputs, "old-refresh");

    const { body, options } = callAt(0);
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("old-refresh");
    expect(body.get("scope")).toBe("calendar.read");
    expect(body.get("audience")).toBe("calendar-api");
    expect(decodeBasic(options.headers.Authorization)).toBe("infisical-client:super-secret-value");
    expect(options["axios-retry"]).toEqual({ retries: 0 });
    expect(result).toMatchObject({ status: "refreshed", accessToken: "new-access", refreshToken: "rotated-refresh" });
  });

  test("leaves the refresh token unset when the server doesn't rotate it", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse({ access_token: "new-access" }));
    const result = await refreshOAuth2UserToken(providerInputs, "old-refresh");
    expect(result).toMatchObject({ status: "refreshed", refreshToken: undefined, expiresAt: null });
  });

  test("reports a dead refresh token as rejected without leaking it", async () => {
    mockedPost.mockRejectedValueOnce(
      upstreamError(400, { error: "invalid_grant", error_description: "Token old-refresh has been revoked" })
    );

    const result = await refreshOAuth2UserToken(providerInputs, "old-refresh");

    expect(result.status).toBe("rejected");
    expect(result.status === "rejected" && result.reason).toMatch(/invalid_grant: Token \[REDACTED\] has been revoked/);
  });

  test("redacts a refresh token that the length limit would cut in half", async () => {
    const refreshToken = "rt-0123456789abcdefghijklmnopqrstuvwxyz";
    // "invalid_grant: " plus this padding puts the limit in the middle of the token
    const padding = "x".repeat(600 - "invalid_grant: ".length - 10);
    mockedPost.mockRejectedValueOnce(
      upstreamError(400, { error: "invalid_grant", error_description: `${padding}${refreshToken}` })
    );

    const result = await refreshOAuth2UserToken(providerInputs, refreshToken);

    expect(result.status).toBe("rejected");
    expect(result.status === "rejected" && result.reason).not.toContain(refreshToken.slice(0, 10));
  });

  test("treats GitHub's HTTP 200 bad_refresh_token as rejected", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse({ error: "bad_refresh_token" }));
    await expect(refreshOAuth2UserToken(providerInputs, "old-refresh")).resolves.toMatchObject({
      status: "rejected"
    });
  });

  test("throws for errors that are not about the user's refresh token", async () => {
    mockedPost.mockRejectedValueOnce(upstreamError(401, { error: "invalid_client" }));
    await expect(refreshOAuth2UserToken(providerInputs, "old-refresh")).rejects.toThrow(
      /rejected the token refresh: invalid_client/
    );
  });
});

describe("exchangeOAuth2AuthorizationCode", () => {
  const providerInputs = DynamicSecretOAuth2Schema.parse({ ...userInputs, scope: "read write" });
  const exchange = { code: "auth-code", codeVerifier: "verifier", redirectUri: "https://app.example.com/cb" };

  beforeEach(() => {
    mockedPost.mockReset();
  });

  test("redeems the code with PKCE and client authentication, without retries", async () => {
    mockedPost.mockResolvedValueOnce(
      tokenResponse({ access_token: "access", refresh_token: "refresh", expires_in: 3600, token_type: "Bearer" })
    );

    await expect(exchangeOAuth2AuthorizationCode(providerInputs, exchange)).resolves.toMatchObject({
      accessToken: "access",
      refreshToken: "refresh",
      tokenType: "Bearer"
    });

    const { url, body, options } = callAt(0);
    expect(url).toBe(TOKEN_URL);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("auth-code");
    expect(body.get("code_verifier")).toBe("verifier");
    expect(body.get("redirect_uri")).toBe("https://app.example.com/cb");
    expect(decodeBasic(options.headers.Authorization)).toBe("infisical-client:super-secret-value");
    expect(options["axios-retry"]).toEqual({ retries: 0 });
  });

  test("refuses a response without a refresh token", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse({ access_token: "access", expires_in: 3600 }));
    await expect(exchangeOAuth2AuthorizationCode(providerInputs, exchange)).rejects.toThrow(
      "returned no refresh token"
    );
  });

  test("reports a rejected code without leaking it", async () => {
    mockedPost.mockRejectedValueOnce(
      upstreamError(400, { error: "invalid_grant", error_description: "Code auth-code expired" })
    );
    await expect(exchangeOAuth2AuthorizationCode(providerInputs, exchange)).rejects.toThrow(
      /rejected the authorization code: invalid_grant: Code \[REDACTED\] expired/
    );
  });
});

describe("revokeOAuth2Token", () => {
  beforeEach(() => {
    mockedPost.mockReset();
  });

  test("sends a refresh_token hint when revoking a refresh token", async () => {
    mockedPost.mockResolvedValueOnce(tokenResponse({}));
    await revokeOAuth2Token(DynamicSecretOAuth2Schema.parse(userInputs), "user-refresh", "refresh_token");

    const { url, body } = callAt(0);
    expect(url).toBe(REVOCATION_URL);
    expect(body.get("token")).toBe("user-refresh");
    expect(body.get("token_type_hint")).toBe("refresh_token");
  });
});

describe("OAuth2Provider.validateProviderInputs with leases and connections", () => {
  test("asks only to delete the users' connections, which also ends their leases", async () => {
    mockedHasConnections.mockResolvedValueOnce(true);
    await expect(
      OAuth2Provider(providerDeps).validateProviderInputs(
        { ...userInputs, clientId: "other-client" },
        { ...metadata, previousInputs: userInputs, hasActiveLeases: true, dynamicSecretId: "ds-1" }
      )
    ).rejects.toThrow(
      "has connected users, because only the client that issued their tokens can revoke or refresh them. Delete the users' connections first, which also ends their leases, then change the client ID."
    );
  });

  test("asks to revoke the leases when no users are connected", async () => {
    await expect(
      OAuth2Provider(providerDeps).validateProviderInputs(
        { ...baseInputs, clientId: "other-client" },
        { ...metadata, previousInputs: baseInputs, hasActiveLeases: true }
      )
    ).rejects.toThrow(
      "has active leases, because only the client that issued their tokens can revoke or refresh them. Revoke the active leases first, then change the client ID."
    );
  });
});
