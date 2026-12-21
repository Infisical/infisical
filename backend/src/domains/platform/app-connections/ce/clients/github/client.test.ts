/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { generateKeyPairSync } from "node:crypto";

import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `vi.mock` factories are hoisted above imports, so the spies they reference must come from `vi.hoisted`.
const { blockMock, requestMock, safeRequestMock } = vi.hoisted(() => ({
  blockMock: vi.fn(),
  requestMock: vi.fn(),
  safeRequestMock: vi.fn()
}));

// safeRequest validates the host, pins the connection to the validated IPs, and disables redirects;
// its behaviour is covered by safe-request.test.ts. Here we only assert that the non-gateway path
// delegates to it (rather than issuing a raw, un-pinned request).
vi.mock("@app/lib/validator", () => ({
  blockLocalAndPrivateIpAddresses: (...args: unknown[]) => (blockMock as any)(...args),
  safeRequest: { request: (...args: unknown[]) => (safeRequestMock as any)(...args) }
}));
vi.mock("@app/lib/config/request", () => ({
  request: { request: (...args: unknown[]) => (requestMock as any)(...args) }
}));
// Stub out the heavier transitive imports so the module loads in isolation.
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));
vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));
vi.mock("@app/lib/crypto", async () => {
  const { default: jsonwebtoken } = await import("jsonwebtoken");
  return { crypto: { jwt: () => jsonwebtoken } };
});
vi.mock("@app/lib/validator/validate-host", () => ({
  verifyHostInputValidity: vi.fn(async ({ host }: { host: string }) => [host])
}));
vi.mock("../../models/app-connection-method-names", () => ({ getAppConnectionMethodName: vi.fn() }));

// eslint-disable-next-line import/first
import { FakeGatewayConnectionService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-connection-service";
// eslint-disable-next-line import/first
import { FakeGatewayRoutingService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-routing-service";

// eslint-disable-next-line import/first
import { GitHubConnectionMethod } from "../../models/providers/github/github-connection-enums";
// eslint-disable-next-line import/first
import { TGitHubConnection } from "../../models/providers/github/github-connection-types";
// eslint-disable-next-line import/first
import { GitHubClient, requestWithGitHubGateway, signGitHubAppJwt, TGitHubClientDeps } from "./client";

describe("requestWithGitHubGateway: non-gateway request handling", () => {
  beforeEach(() => {
    blockMock.mockReset();
    requestMock.mockReset();
    safeRequestMock.mockReset();
    safeRequestMock.mockResolvedValue({ data: {}, status: 200, headers: {} });
  });

  it("routes the non-gateway request through safeRequest (host-validated + IP-pinned + no redirects)", async () => {
    await requestWithGitHubGateway({ gatewayId: null }, new FakeGatewayConnectionService(), {
      url: "https://api.github.com/user/repos",
      method: "GET"
    });

    expect(safeRequestMock).toHaveBeenCalledTimes(1);
    expect(safeRequestMock).toHaveBeenCalledWith(expect.objectContaining({ url: "https://api.github.com/user/repos" }));
    // The raw, non-pinning client must not be used on the direct path.
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("rejects a request with no URL instead of throwing a raw TypeError", async () => {
    await expect(
      requestWithGitHubGateway({ gatewayId: null }, new FakeGatewayConnectionService(), { method: "GET" })
    ).rejects.toThrow(/missing a target URL/);

    expect(safeRequestMock).not.toHaveBeenCalled();
  });
});

const NOW_SECONDS = 1_765_000_000;
const { privateKey: APP_PRIVATE_KEY, publicKey: APP_PUBLIC_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" }
});
const indentedKey = APP_PRIVATE_KEY.split("\n")
  .map((line) => `    ${line}  `)
  .join("\n");

const verifiedClaims = (token: string) =>
  jwt.verify(token, APP_PUBLIC_KEY, { algorithms: ["RS256"], clockTimestamp: NOW_SECONDS }) as jwt.JwtPayload;

describe("signGitHubAppJwt", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW_SECONDS * 1000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("signs an RS256 JWT issued by the app, backdated 60s and expiring in 5 minutes by default", () => {
    const token = signGitHubAppJwt("12345", APP_PRIVATE_KEY);

    expect(jwt.decode(token, { complete: true })?.header).toMatchObject({ alg: "RS256" });
    expect(verifiedClaims(token)).toEqual({ iat: NOW_SECONDS - 60, exp: NOW_SECONDS + 300, iss: "12345" });
  });

  it("trims every line of the key by default, so an indented key still signs", () => {
    expect(verifiedClaims(signGitHubAppJwt("12345", indentedKey)).iss).toBe("12345");
  });

  it("uses the key as entered and the given window when asked", () => {
    const token = signGitHubAppJwt("12345", APP_PRIVATE_KEY, {
      iatBackdateSeconds: 5,
      expiresInSeconds: 60,
      trimKeyLines: false
    });

    expect(verifiedClaims(token)).toEqual({ iat: NOW_SECONDS - 5, exp: NOW_SECONDS + 60, iss: "12345" });
    expect(() => signGitHubAppJwt("12345", indentedKey, { trimKeyLines: false })).toThrow(/asymmetric key/);
  });
});

describe("GitHubClient.getAppAuthToken", () => {
  const sharedAppEnv = {
    INF_APP_CONNECTION_GITHUB_APP_ID: "777",
    INF_APP_CONNECTION_GITHUB_APP_SLUG: "infisical-app",
    INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID: "client-id",
    INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET: "client-secret",
    INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY: indentedKey,
    INF_APP_CONNECTION_GITHUB_APP_HOST: undefined as string | undefined
  };

  const appConnection = (overrides: Partial<TGitHubConnection> = {}, credentials: Record<string, unknown> = {}) =>
    ({
      id: "connection-id",
      orgId: "org-id",
      projectId: null,
      method: GitHubConnectionMethod.App,
      gatewayId: null,
      gatewayPoolId: null,
      credentials: { installationId: "4242", host: "attacker.example.com", instanceType: "cloud", ...credentials },
      ...overrides
    }) as unknown as TGitHubConnection;

  const buildDeps = ({
    env = sharedAppEnv,
    orgApp
  }: { env?: typeof sharedAppEnv; orgApp?: Record<string, unknown> } = {}) => {
    const gatewayConnectionService = new FakeGatewayConnectionService();
    const gatewayRoutingService = new FakeGatewayRoutingService().setPool("pool-1", [{ id: "gw-pool" }]);
    const deps = {
      gatewayConnectionService,
      gatewayRoutingService,
      instanceConfigService: { getOverridableEnv: vi.fn(async () => env) },
      gitHubAppDAL: { findOne: vi.fn(async () => orgApp) },
      kmsDataKeyService: {
        createCipherPairWithDataKey: vi.fn(async () => ({
          decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
        }))
      }
    } as unknown as TGitHubClientDeps;
    return { deps, gatewayConnectionService };
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW_SECONDS * 1000);
    blockMock.mockReset();
    requestMock.mockReset();
    safeRequestMock.mockReset();
    safeRequestMock.mockResolvedValue({ data: { token: "ghs_direct", expires_at: "" }, status: 201, headers: {} });
    requestMock.mockResolvedValue({ data: { token: "ghs_gateway", expires_at: "" }, status: 201, headers: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("mints the shared app's installation token on api.github.com through safeRequest, ignoring the connection's host", async () => {
    const { deps } = buildDeps();

    await expect(new GitHubClient(appConnection(), deps).getAppAuthToken()).resolves.toBe("ghs_direct");

    expect(requestMock).not.toHaveBeenCalled();
    expect(safeRequestMock).toHaveBeenCalledTimes(1);
    const [requestConfig] = safeRequestMock.mock.calls[0];
    expect(requestConfig).toEqual({
      url: "https://api.github.com/app/installations/4242/access_tokens",
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: expect.stringMatching(/^Bearer /),
        "X-GitHub-Api-Version": "2022-11-28"
      }
    });
    expect(verifiedClaims(requestConfig.headers.Authorization.slice("Bearer ".length))).toEqual({
      iat: NOW_SECONDS - 60,
      exp: NOW_SECONDS + 300,
      iss: "777"
    });
    expect(blockMock.mock.calls.map(([url]) => url)).toEqual(["https://github.com", "https://api.github.com"]);
  });

  it("targets an org-managed GitHub Enterprise Server app's own host and API path", async () => {
    const { deps } = buildDeps({
      orgApp: {
        appId: "31337",
        slug: "ghe-app",
        clientId: "ghe-client",
        encryptedClientSecret: Buffer.from("secret"),
        encryptedPrivateKey: Buffer.from(APP_PRIVATE_KEY),
        host: "ghe.corp.example.com",
        instanceType: "server",
        projectId: null
      }
    });

    await new GitHubClient(appConnection({}, { gitHubAppId: "github-app-id" }), deps).getAppAuthToken();

    const [requestConfig] = safeRequestMock.mock.calls[0];
    expect(requestConfig.url).toBe("https://ghe.corp.example.com/api/v3/app/installations/4242/access_tokens");
    expect(verifiedClaims(requestConfig.headers.Authorization.slice("Bearer ".length)).iss).toBe("31337");
  });

  it("tunnels through the gateway its pool resolves to, sending the API host as Host", async () => {
    const { deps, gatewayConnectionService } = buildDeps();

    await expect(new GitHubClient(appConnection({ gatewayPoolId: "pool-1" }), deps).getAppAuthToken()).resolves.toBe(
      "ghs_gateway"
    );

    expect(safeRequestMock).not.toHaveBeenCalled();
    expect(gatewayConnectionService.platformRequests).toEqual([
      { gatewayId: "gw-pool", targetHost: "api.github.com", targetPort: 443 }
    ]);
    expect(gatewayConnectionService.proxyRequests.map((proxy) => proxy.gatewayId)).toEqual(["gw-pool"]);
    const [requestConfig] = requestMock.mock.calls[0];
    expect(requestConfig).toMatchObject({
      url: `https://localhost:${FakeGatewayConnectionService.proxyPort}/app/installations/4242/access_tokens`,
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        Host: "api.github.com"
      }
    });
    expect(requestConfig.headers.Authorization).toMatch(/^Bearer /);
  });
});
