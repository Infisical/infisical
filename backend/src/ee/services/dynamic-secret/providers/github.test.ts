import { generateKeyPairSync } from "node:crypto";

import { AxiosError, AxiosRequestConfig } from "axios";
import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { GithubProvider } from "./github";

const { mockedRequest } = vi.hoisted(() => ({
  mockedRequest: vi.fn<(config: AxiosRequestConfig) => Promise<unknown>>()
}));

vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: { request: mockedRequest }
}));

vi.mock("@app/lib/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/crypto")>();
  const { default: jsonwebtoken } = await import("jsonwebtoken");
  return { ...actual, crypto: { ...actual.crypto, jwt: () => jsonwebtoken } };
});

const NOW_SECONDS = 1_765_000_000;
const { privateKey: APP_PRIVATE_KEY, publicKey: APP_PUBLIC_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" }
});

const inputs = { appId: 4321, installationId: 99, privateKey: APP_PRIVATE_KEY };

const verifiedClaims = (token: string) =>
  jwt.verify(token, APP_PUBLIC_KEY, { algorithms: ["RS256"], clockTimestamp: NOW_SECONDS }) as jwt.JwtPayload;

describe("GithubProvider installation token request", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW_SECONDS * 1000);
    mockedRequest.mockReset();
    mockedRequest.mockResolvedValue({
      status: 201,
      data: { token: "ghs_lease", expires_at: "2026-12-15T01:00:00Z", permissions: { contents: "read" } }
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("posts to the fixed api.github.com with the v3 Accept header and a 60s JWT backdated 5s", async () => {
    await expect(GithubProvider().validateConnection(inputs, {} as never)).resolves.toBe(true);

    expect(mockedRequest).toHaveBeenCalledTimes(1);
    const [requestConfig] = mockedRequest.mock.calls[0];
    const { Authorization: authorization, ...headers } = requestConfig.headers as Record<string, string>;
    expect({ ...requestConfig, headers }).toEqual({
      url: "https://api.github.com/app/installations/99/access_tokens",
      method: "POST",
      headers: {
        Accept: "application/vnd.github.v3+json",
        "X-GitHub-Api-Version": "2022-11-28"
      }
    });
    expect(authorization).toMatch(/^Bearer /);
    expect(verifiedClaims(authorization.slice("Bearer ".length))).toEqual({
      iat: NOW_SECONDS - 5,
      exp: NOW_SECONDS + 60,
      iss: "4321"
    });
  });

  test("returns the minted token as the lease", async () => {
    const lease = await GithubProvider().create({ inputs } as never);

    expect(lease.data).toEqual({
      TOKEN: "ghs_lease",
      EXPIRES_AT: "2026-12-15T01:00:00Z",
      PERMISSIONS: { contents: "read" },
      REPOSITORY_SELECTION: undefined
    });
  });

  test("signs the key as entered, without trimming its inner lines", async () => {
    const indentedKey = APP_PRIVATE_KEY.split("\n")
      .map((line, index) => (index === 0 ? line : `  ${line}`))
      .join("\n");

    await expect(
      GithubProvider().validateConnection({ ...inputs, privateKey: indentedKey }, {} as never)
    ).rejects.toThrow(/^Failed to connect with provider: Failed to sign JWT\.$/);
    expect(mockedRequest).not.toHaveBeenCalled();
  });

  test("reports an authentication failure from GitHub as a bad request", async () => {
    mockedRequest.mockRejectedValue(
      new AxiosError("Request failed with status code 401", "ERR_BAD_REQUEST", undefined, undefined, {
        status: 401,
        data: { message: "A JSON web token could not be decoded" },
        statusText: "",
        headers: {},
        config: {} as never
      })
    );

    await expect(GithubProvider().validateConnection(inputs, {} as never)).rejects.toThrow(
      "Failed to connect with provider: Failed to fetch GitHub installation access token. GitHub API Error: 401 - A JSON web token could not be decoded"
    );
  });
});
