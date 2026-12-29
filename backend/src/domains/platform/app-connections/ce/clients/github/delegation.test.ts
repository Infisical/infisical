import { generateKeyPairSync } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { GitHubConnectionMethod } from "../../models/providers/github/github-connection-enums";
import { TGitHubConnection } from "../../models/providers/github/github-connection-types";
import {
  GitHubDelegationCredentialSchema,
  TGitHubDelegationCredential
} from "../../models/providers/github/github-delegation-schemas";
import { gitHubAppJwtHeaders } from "./client";
import { getGitHubDelegationInstallation, revokeGitHubDelegationToken } from "./delegation";

const http = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn(), delete: vi.fn() }));
vi.mock("@app/lib/validator", () => ({ safeRequest: http }));
vi.mock("@app/lib/crypto", async () => {
  const { default: jsonwebtoken } = await import("jsonwebtoken");
  return { crypto: { jwt: () => jsonwebtoken } };
});

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" }
});
const resolveCredentials = vi.fn().mockResolvedValue({ appId: "3", privateKey, host: "github.com" });
const connectionId = "f011573d-a0cd-40ef-a799-2a8b553e5691";
const connection = {
  id: connectionId,
  orgId: "org",
  projectId: "project",
  method: GitHubConnectionMethod.App,
  credentials: { installationId: "7", gitHubAppId: "app", instanceType: "cloud" }
} as TGitHubConnection;
const installation = (overrides: Partial<TGitHubConnection> = {}) =>
  getGitHubDelegationInstallation({ ...connection, ...overrides } as TGitHubConnection, {
    gitHubAppCredentials: { resolveCredentials }
  });
const credential: TGitHubDelegationCredential = {
  type: "github-app",
  connectionId,
  repositories: { type: "selected", ids: [41] },
  permissions: { contents: "read" },
  maxSessionSeconds: 900
};
const account = { id: 30, login: "example", type: "User" };
const approved = {
  account,
  suspended_at: null,
  repository_selection: "all",
  permissions: { contents: "write", metadata: "read", workflows: "write" }
};
const repositories = [
  { id: 41, full_name: "example/first", owner: account },
  { id: 42, full_name: "example/second", owner: account }
];
const issued = () => ({
  token: "scoped-token",
  expires_at: new Date(Date.now() + 3600000).toISOString(),
  permissions: { contents: "read", metadata: "read" },
  repositories: [{ id: 41 }]
});

beforeEach(() => {
  resolveCredentials.mockClear();
  http.get
    .mockReset()
    .mockResolvedValueOnce({ data: approved })
    .mockResolvedValueOnce({ data: { total_count: 2, repositories } });
  http.request
    .mockReset()
    .mockResolvedValueOnce({ data: { token: "inventory-token" } })
    .mockResolvedValueOnce({ data: issued() });
  http.delete.mockReset().mockResolvedValue({ status: 204 });
});

describe("GitHub App delegation", () => {
  it("normalizes an uppercase connection UUID before resolving the scope", async () => {
    const provider = await installation();
    const normalized = GitHubDelegationCredentialSchema.parse({
      ...credential,
      connectionId: connectionId.toUpperCase()
    });

    expect(normalized.connectionId).toBe(connectionId);
    await expect(provider.resolveScope(normalized)).resolves.toMatchObject({ repositories: [{ id: 41 }] });
    expect(GitHubDelegationCredentialSchema.safeParse({ ...credential, connectionId: "invalid" }).success).toBe(false);
  });
  it("uses the connection's App, requests only the selected repository and issues read access from a write installation", async () => {
    const provider = await installation();
    const scope = await provider.resolveScope(credential);
    const retain = vi.fn();
    await expect(provider.issueToken(scope, retain)).resolves.toEqual(expect.any(Date));
    expect(resolveCredentials).toHaveBeenCalledWith({ orgId: "org", projectId: "project", gitHubAppId: "app" });
    expect(scope.repositories).toEqual([{ id: 41, fullName: "example/first" }]);
    expect(http.request).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ data: { permissions: { metadata: "read" } } })
    );
    expect(http.request).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        url: "https://api.github.com/app/installations/7/access_tokens",
        method: "POST",
        data: { repository_ids: [41], permissions: { contents: "read", metadata: "read" } }
      })
    );
    expect(http.delete).toHaveBeenCalledWith(
      "https://api.github.com/installation/token",
      expect.objectContaining({
        headers: gitHubAppJwtHeaders("inventory-token")
      })
    );
    expect(retain).toHaveBeenCalledWith("scoped-token", expect.any(Date));
  });

  it("refuses a gateway or an enterprise App before sending requests", async () => {
    await expect(installation({ gatewayPoolId: "pool" })).rejects.toThrow(/direct/);
    resolveCredentials.mockResolvedValueOnce({ host: "enterprise.example.com" });
    await expect(installation()).rejects.toThrow(/GitHub.com/);
    expect(http.get).not.toHaveBeenCalled();
  });

  it.each([{ suspended_at: "2026-01-01" }, { account: { ...account, type: "Organization" } }])(
    "refuses an unsupported installation",
    async (change) => {
      http.get.mockReset().mockResolvedValueOnce({ data: { ...approved, ...change } });
      await expect(installation()).rejects.toThrow(/active personal/);
      expect(http.request).not.toHaveBeenCalled();
    }
  );

  it("refuses a permission missing from the installation before minting", async () => {
    http.get.mockReset().mockResolvedValueOnce({ data: { ...approved, permissions: { metadata: "read" } } });
    const provider = await installation();
    await expect(provider.resolveScope(credential)).rejects.toThrow(/contents: read/);
    expect(http.request).not.toHaveBeenCalled();
  });

  it("refuses unselected repositories, empty selections and duplicate IDs", async () => {
    const provider = await installation();
    await expect(
      provider.resolveScope({ ...credential, repositories: { type: "selected", ids: [99] } })
    ).rejects.toThrow(/accessible/);
    expect(http.request).toHaveBeenCalledTimes(1);
    for (const selection of [
      { type: "selected", ids: [] },
      { type: "selected", ids: [41, 41] },
      { type: "all-personal" }
    ]) {
      expect(GitHubDelegationCredentialSchema.safeParse({ ...credential, repositories: selection }).success).toBe(
        false
      );
    }
  });

  it("fails explicitly and revokes the inventory token if the repository count exceeds the page budget", async () => {
    http.get
      .mockReset()
      .mockResolvedValueOnce({ data: approved })
      .mockResolvedValueOnce({ data: { total_count: 10_001, repositories: repositories.slice(0, 1) } });
    const provider = await installation();

    await expect(provider.listRepositories()).rejects.toThrow(/repository listing limit exceeded/);
    expect(http.get).toHaveBeenCalledTimes(2);
    expect(http.get).toHaveBeenLastCalledWith(
      "https://api.github.com/installation/repositories?per_page=100&page=1",
      expect.anything()
    );
    expect(http.delete).toHaveBeenCalledOnce();
  });

  it("revokes the inventory token when the repository list changes between pages", async () => {
    http.get
      .mockReset()
      .mockResolvedValueOnce({ data: approved })
      .mockResolvedValueOnce({ data: { total_count: 2, repositories: repositories.slice(0, 1) } })
      .mockResolvedValueOnce({ data: { total_count: 1, repositories: [] } });
    const provider = await installation();
    await expect(provider.resolveScope(credential)).rejects.toThrow(/changed/);
    expect(http.delete).toHaveBeenCalledOnce();
  });

  it.each([
    { repositories: [{ id: 42 }] },
    { repositories: [{ id: 41 }, { id: 42 }] },
    { permissions: { contents: "write", metadata: "read" } },
    { permissions: { contents: "read", metadata: "read", workflows: "write" } },
    { expires_at: "2020-01-01T00:00:00Z" }
  ])("retains a mismatched token for revocation without returning it", async (change) => {
    const provider = await installation();
    const scope = await provider.resolveScope(credential);
    http.request.mockReset().mockResolvedValueOnce({ data: { ...issued(), ...change } });
    const retain = vi.fn();
    await expect(provider.issueToken(scope, retain)).rejects.toThrow(/did not match/);
    expect(retain).toHaveBeenCalledWith("scoped-token", expect.any(Date));
    expect(http.request).toHaveBeenCalledOnce();
  });

  it("revokes the new token if it cannot be retained", async () => {
    const provider = await installation();
    const scope = await provider.resolveScope(credential);
    await expect(
      provider.issueToken(scope, vi.fn().mockRejectedValue(new Error("storage unavailable")))
    ).rejects.toThrow(/storage unavailable/);
    expect(http.delete).toHaveBeenLastCalledWith(
      "https://api.github.com/installation/token",
      expect.objectContaining({
        headers: gitHubAppJwtHeaders("scoped-token")
      })
    );
  });

  it("accepts an already-invalid token on retry and sanitizes other errors", async () => {
    http.delete.mockRejectedValueOnce({ isAxiosError: true, response: { status: 401 } });
    await expect(revokeGitHubDelegationToken("fixture")).resolves.toBeUndefined();
    http.delete.mockRejectedValueOnce(new Error("secret header"));
    await expect(revokeGitHubDelegationToken("fixture")).rejects.toThrow(
      "GitHub installation token revocation failed."
    );
  });
});
