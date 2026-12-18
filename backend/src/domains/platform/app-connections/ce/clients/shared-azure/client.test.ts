import { generateKeyPairSync } from "crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import {
  azureConnectionFederatedCredential,
  AzureTokenClient,
  cachedManagedIdentityAccessToken,
  isAzureAccessTokenValid
} from "./client";

const config = vi.hoisted(() => ({ SITE_URL: "https://app.test" as string | undefined }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));

const requestMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@app/lib/config/request", () => ({ request: requestMock }));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const connection = { id: "11111111-1111-1111-1111-111111111111", orgId: "22222222-2222-2222-2222-222222222222" };

const TENANT_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const CLIENT_ID = "33333333-4444-5555-6666-777777777777";
const CLIENT_SECRET = "client-secret-value";
const SCOPE = "https://vault.azure.net/.default";
const NOW = new Date("2026-06-01T12:00:00.000Z");

const tenantTokenUrl = (tenant: string) => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }) as string;
const publicKeyDerBase64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
const certificatePem = `-----BEGIN CERTIFICATE-----\n${publicKeyDerBase64.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----`;

const decodeJwtPart = <T>(jwt: string, index: number) =>
  JSON.parse(Buffer.from(jwt.split(".")[index], "base64url").toString("utf8")) as T;

const lastPost = () => {
  expect(requestMock.post).toHaveBeenCalledTimes(1);
  return requestMock.post.mock.calls[0] as [string, unknown, unknown?];
};

const formEntries = (body: unknown) => {
  expect(body).toBeInstanceOf(URLSearchParams);
  return [...(body as URLSearchParams).entries()];
};

const appConnection = {
  id: connection.id,
  orgId: connection.orgId,
  app: "azure-key-vault",
  method: "managed-identity"
} as unknown as Parameters<AzureTokenClient["withManagedIdentity"]>[0]["appConnection"];

describe("azureConnectionFederatedCredential", () => {
  afterEach(() => {
    config.SITE_URL = "https://app.test";
  });

  test("returns the values to add to the federated credential", () => {
    expect(azureConnectionFederatedCredential(connection)).toEqual({
      issuerUrl: `https://app.test/api/v1/oidc-issuer/organizations/${connection.orgId}`,
      subjectIdentifier: `app-connection:${connection.id}`,
      audience: "api://AzureADTokenExchange"
    });
  });

  test("returns no issuer when SITE_URL is not set", () => {
    config.SITE_URL = undefined;

    expect(azureConnectionFederatedCredential(connection).issuerUrl).toBeNull();
  });
});

describe("isAzureAccessTokenValid", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("accepts a token that expires more than five minutes from now", () => {
    expect(isAzureAccessTokenValid({ accessToken: "t", expiresAt: NOW.getTime() + 5 * 60 * 1000 + 1 })).toBe(true);
  });

  test("rejects a token that expires within five minutes", () => {
    expect(isAzureAccessTokenValid({ accessToken: "t", expiresAt: NOW.getTime() + 5 * 60 * 1000 })).toBe(false);
  });

  test("rejects a missing token or expiry", () => {
    expect(isAzureAccessTokenValid({ expiresAt: NOW.getTime() + 60 * 60 * 1000 })).toBe(false);
    expect(isAzureAccessTokenValid({ accessToken: "t" })).toBe(false);
    expect(isAzureAccessTokenValid({ accessToken: "", expiresAt: NOW.getTime() + 60 * 60 * 1000 })).toBe(false);
  });
});

describe("AzureTokenClient", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    requestMock.post.mockReset();
    requestMock.get.mockReset();
    requestMock.post.mockResolvedValue({ data: { access_token: "issued-token", expires_in: 3600 } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("exchangeAuthorizationCode", () => {
    const input = {
      code: "auth-code",
      scope: "openid offline_access https://vault.azure.net/.default",
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: "https://app.test/organization/app-connections/azure/oauth/callback"
    };

    test("posts the authorization code grant as URLSearchParams to the tenant token endpoint", async () => {
      const response = await new AzureTokenClient(TENANT_ID).exchangeAuthorizationCode(input);

      const [url, body, options] = lastPost();
      expect(url).toBe(tenantTokenUrl(TENANT_ID));
      expect(formEntries(body)).toEqual([
        ["grant_type", "authorization_code"],
        ["code", input.code],
        ["scope", input.scope],
        ["client_id", CLIENT_ID],
        ["client_secret", CLIENT_SECRET],
        ["redirect_uri", input.redirectUri]
      ]);
      expect(options).toBeUndefined();
      expect(response).toEqual({ data: { access_token: "issued-token", expires_in: 3600 } });
    });

    test.each([undefined, ""])("falls back to the common endpoint when the tenant is %j", async (tenant) => {
      await new AzureTokenClient(tenant).exchangeAuthorizationCode(input);

      expect(lastPost()[0]).toBe(tenantTokenUrl("common"));
    });
  });

  describe("refresh", () => {
    const input = {
      refreshToken: "refresh-token",
      scope: "https://app.azconfig.io/.default openid offline_access",
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET
    };

    test("posts the refresh token grant as URLSearchParams to the tenant token endpoint", async () => {
      await new AzureTokenClient(TENANT_ID).refresh(input);

      const [url, body, options] = lastPost();
      expect(url).toBe(tenantTokenUrl(TENANT_ID));
      expect(formEntries(body)).toEqual([
        ["grant_type", "refresh_token"],
        ["scope", input.scope],
        ["client_id", CLIENT_ID],
        ["client_secret", CLIENT_SECRET],
        ["refresh_token", input.refreshToken]
      ]);
      expect(options).toBeUndefined();
    });

    test.each([undefined, ""])("falls back to the common endpoint when the tenant is %j", async (tenant) => {
      await new AzureTokenClient(tenant).refresh(input);

      expect(lastPost()[0]).toBe(tenantTokenUrl("common"));
    });
  });

  describe("withClientSecret", () => {
    const input = { scope: SCOPE, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };

    test("posts the client credentials grant as URLSearchParams to the tenant token endpoint", async () => {
      await new AzureTokenClient(TENANT_ID).withClientSecret(input);

      const [url, body, options] = lastPost();
      expect(url).toBe(tenantTokenUrl(TENANT_ID));
      expect(formEntries(body)).toEqual([
        ["grant_type", "client_credentials"],
        ["scope", SCOPE],
        ["client_id", CLIENT_ID],
        ["client_secret", CLIENT_SECRET]
      ]);
      expect(options).toBeUndefined();
    });

    test.each([undefined, ""])("falls back to the common endpoint when the tenant is %j", async (tenant) => {
      await new AzureTokenClient(tenant).withClientSecret(input);

      expect(lastPost()[0]).toBe(tenantTokenUrl("common"));
    });
  });

  describe("withCertificate", () => {
    const input = { scope: SCOPE, clientId: CLIENT_ID, privateKey: privateKeyPem, certificateBody: certificatePem };

    test("posts a client assertion grant as URLSearchParams to the tenant token endpoint", async () => {
      await new AzureTokenClient(TENANT_ID).withCertificate(input);

      const [url, body, options] = lastPost();
      expect(url).toBe(tenantTokenUrl(TENANT_ID));
      const entries = formEntries(body);
      expect(entries.map(([key]) => key)).toEqual([
        "grant_type",
        "scope",
        "client_id",
        "client_assertion_type",
        "client_assertion"
      ]);
      const fields = Object.fromEntries(entries);
      expect(fields.grant_type).toBe("client_credentials");
      expect(fields.scope).toBe(SCOPE);
      expect(fields.client_id).toBe(CLIENT_ID);
      expect(fields.client_assertion_type).toBe("urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
      expect(options).toBeUndefined();

      const nowSeconds = Math.floor(NOW.getTime() / 1000);
      expect(decodeJwtPart<{ alg: string; typ: string }>(fields.client_assertion, 0)).toMatchObject({
        alg: "RS256",
        typ: "JWT"
      });
      expect(decodeJwtPart(fields.client_assertion, 1)).toEqual({
        aud: tenantTokenUrl(TENANT_ID),
        exp: nowSeconds + 600,
        iss: CLIENT_ID,
        jti: expect.any(String) as string,
        nbf: nowSeconds,
        sub: CLIENT_ID
      });
    });

    test("posts to the common endpoint without a tenant while the assertion audience names an undefined tenant", async () => {
      await new AzureTokenClient(undefined).withCertificate(input);

      const [url, body] = lastPost();
      expect(url).toBe(tenantTokenUrl("common"));
      const assertion = Object.fromEntries(formEntries(body)).client_assertion;
      expect(decodeJwtPart<{ aud: string }>(assertion, 1).aud).toBe(tenantTokenUrl("undefined"));
    });

    test("throws RuleViolationError for an unusable private key and sends nothing", async () => {
      await expect(
        new AzureTokenClient(TENANT_ID).withCertificate({ ...input, privateKey: "not-a-key" })
      ).rejects.toThrow(RuleViolationError);
      await expect(
        new AzureTokenClient(TENANT_ID).withCertificate({ ...input, privateKey: "not-a-key" })
      ).rejects.toThrow("Invalid private key format provided. Expected PEM format private key.");
      expect(requestMock.post).not.toHaveBeenCalled();
    });
  });

  describe("withClientSecretForm", () => {
    const input = { scope: "https://graph.microsoft.com/.default", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };

    test("posts a string form body with an explicit Content-Type to the login.microsoftonline.com tenant URL", async () => {
      await new AzureTokenClient(TENANT_ID).withClientSecretForm(input);

      const [url, body, options] = lastPost();
      expect(url).toBe(tenantTokenUrl(TENANT_ID));
      expect(typeof body).toBe("string");
      expect(body).toBe(
        `grant_type=client_credentials&client_id=${CLIENT_ID}&client_secret=${CLIENT_SECRET}&scope=https%3A%2F%2Fgraph.microsoft.com%2F.default`
      );
      expect(options).toEqual({ headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    });

    test("form-encodes reserved characters in the client secret", async () => {
      await new AzureTokenClient(TENANT_ID).withClientSecretForm({ ...input, clientSecret: "a+b/c=d&e f~" });

      const body = lastPost()[1] as string;
      expect(body).toContain("client_secret=a%2Bb%2Fc%3Dd%26e+f%7E");
      expect(new URLSearchParams(body).get("client_secret")).toBe("a+b/c=d&e f~");
    });

    test("does not fall back to common: an undefined tenant is written into the URL", async () => {
      await new AzureTokenClient(undefined).withClientSecretForm(input);

      expect(lastPost()[0]).toBe(tenantTokenUrl("undefined"));
    });

    test("does not fall back to common: an empty tenant leaves an empty path segment", async () => {
      await new AzureTokenClient("").withClientSecretForm(input);

      expect(lastPost()[0]).toBe("https://login.microsoftonline.com//oauth2/v2.0/token");
    });
  });

  describe("withManagedIdentity", () => {
    const signToken = vi.fn();

    beforeEach(() => {
      signToken.mockReset();
      signToken.mockResolvedValue("federated-oidc-token");
    });

    test("signs a federated token for Entra and posts it as a client assertion", async () => {
      const result = await new AzureTokenClient(TENANT_ID).withManagedIdentity(
        { appConnection, clientId: CLIENT_ID, scope: SCOPE },
        { signToken }
      );

      expect(signToken).toHaveBeenCalledWith({ appConnection, audience: "api://AzureADTokenExchange" });

      const [url, body, options] = lastPost();
      expect(url).toBe(tenantTokenUrl(TENANT_ID));
      expect(formEntries(body)).toEqual([
        ["grant_type", "client_credentials"],
        ["scope", SCOPE],
        ["client_id", CLIENT_ID],
        ["client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"],
        ["client_assertion", "federated-oidc-token"]
      ]);
      expect(options).toBeUndefined();
      expect(result).toEqual({ accessToken: "issued-token", expiresAt: NOW.getTime() + 3600 * 1000 });
    });

    test("does not fall back to common: an empty tenant leaves an empty path segment", async () => {
      await new AzureTokenClient("").withManagedIdentity(
        { appConnection, clientId: CLIENT_ID, scope: SCOPE },
        { signToken }
      );

      expect(lastPost()[0]).toBe("https://login.microsoftonline.com//oauth2/v2.0/token");
    });

    test("does not fall back to common: an undefined tenant is written into the URL", async () => {
      await new AzureTokenClient(undefined).withManagedIdentity(
        { appConnection, clientId: CLIENT_ID, scope: SCOPE },
        { signToken }
      );

      expect(lastPost()[0]).toBe(tenantTokenUrl("undefined"));
    });

    test("sends nothing when signing the federated token fails", async () => {
      const error = new Error("SITE_URL is not configured");
      signToken.mockRejectedValue(error);

      await expect(
        new AzureTokenClient(TENANT_ID).withManagedIdentity(
          { appConnection, clientId: CLIENT_ID, scope: SCOPE },
          { signToken }
        )
      ).rejects.toBe(error);
      expect(requestMock.post).not.toHaveBeenCalled();
    });
  });

  describe("error handling", () => {
    const managedIdentityCall = (client: AzureTokenClient) =>
      client.withManagedIdentity(
        { appConnection, clientId: CLIENT_ID, scope: SCOPE },
        { signToken: vi.fn().mockResolvedValue("federated-oidc-token") }
      );

    test.each([
      [
        "exchangeAuthorizationCode",
        (client: AzureTokenClient) =>
          client.exchangeAuthorizationCode({
            code: "c",
            scope: SCOPE,
            clientId: CLIENT_ID,
            clientSecret: CLIENT_SECRET,
            redirectUri: "https://app.test/cb"
          })
      ],
      [
        "refresh",
        (client: AzureTokenClient) =>
          client.refresh({ refreshToken: "r", scope: SCOPE, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
      ],
      [
        "withClientSecret",
        (client: AzureTokenClient) =>
          client.withClientSecret({ scope: SCOPE, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
      ],
      [
        "withCertificate",
        (client: AzureTokenClient) =>
          client.withCertificate({
            scope: SCOPE,
            clientId: CLIENT_ID,
            privateKey: privateKeyPem,
            certificateBody: certificatePem
          })
      ],
      [
        "withClientSecretForm",
        (client: AzureTokenClient) =>
          client.withClientSecretForm({ scope: SCOPE, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
      ],
      ["withManagedIdentity", managedIdentityCall]
    ])("%s rethrows the transport error unchanged", async (_name, call) => {
      const error = Object.assign(new Error("Request failed with status code 401"), {
        response: { status: 401, data: { error: "invalid_client", error_description: "AADSTS7000215" } }
      });
      requestMock.post.mockRejectedValue(error);

      await expect(call(new AzureTokenClient(TENANT_ID))).rejects.toBe(error);
    });
  });
});

describe("cachedManagedIdentityAccessToken", () => {
  const signToken = vi.fn();
  const saveRefreshedCredentials = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    requestMock.post.mockReset();
    requestMock.post.mockResolvedValue({ data: { access_token: "fresh-token", expires_in: 3600 } });
    signToken.mockReset();
    signToken.mockResolvedValue("federated-oidc-token");
    saveRefreshedCredentials.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const withCredentials = (credentials: Record<string, unknown>) => ({ ...appConnection, credentials });

  test("returns the stored token without any request while it is still valid", async () => {
    const token = await cachedManagedIdentityAccessToken(
      {
        appConnection: withCredentials({
          tenantId: TENANT_ID,
          clientId: CLIENT_ID,
          accessToken: "cached-token",
          expiresAt: NOW.getTime() + 60 * 60 * 1000
        }),
        scope: SCOPE
      },
      {
        connectionAccessService: { saveRefreshedCredentials, findById: vi.fn(), reveal: vi.fn() },
        oidcIssuerService: { signToken }
      }
    );

    expect(token).toBe("cached-token");
    expect(signToken).not.toHaveBeenCalled();
    expect(requestMock.post).not.toHaveBeenCalled();
    expect(saveRefreshedCredentials).not.toHaveBeenCalled();
  });

  test("exchanges a new token on the stored tenant and saves it with the other credentials", async () => {
    const credentials = {
      tenantId: TENANT_ID,
      clientId: CLIENT_ID,
      accessToken: "stale-token",
      expiresAt: NOW.getTime() + 60 * 1000
    };

    const token = await cachedManagedIdentityAccessToken(
      { appConnection: withCredentials(credentials), scope: SCOPE },
      {
        connectionAccessService: { saveRefreshedCredentials, findById: vi.fn(), reveal: vi.fn() },
        oidcIssuerService: { signToken }
      }
    );

    expect(token).toBe("fresh-token");
    const [url, body] = lastPost();
    expect(url).toBe(tenantTokenUrl(TENANT_ID));
    expect(Object.fromEntries(formEntries(body))).toMatchObject({ client_id: CLIENT_ID, scope: SCOPE });
    expect(saveRefreshedCredentials).toHaveBeenCalledWith(connection.id, {
      ...credentials,
      accessToken: "fresh-token",
      expiresAt: NOW.getTime() + 3600 * 1000
    });
  });
});
