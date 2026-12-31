import { AxiosError } from "axios";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { FakeScannerClient } from "../../testing/fake-scanner-client";
import { BitbucketScanProviderClient } from "./client";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
const logError = vi.hoisted(() => vi.fn());

vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  request: http
}));
vi.mock("@app/lib/logger", () => ({ logger: { error: logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const API = "https://api.bitbucket.org/2.0";
const HOOK_URL = "https://app.example.com/secret-scanning/webhooks/bitbucket";
const AUTH = `Basic ${Buffer.from("a@b.c:tok").toString("base64")}`;
const headers = { Authorization: AUTH, Accept: "application/json" };

let scanner: FakeScannerClient;
let client: BitbucketScanProviderClient;
const dataSourceWith = (config: Record<string, unknown> = {}) =>
  ({
    id: "ds-1",
    name: "my-source",
    connection: { credentials: { email: "a@b.c", apiToken: "tok" } },
    config: { workspaceSlug: "my space", ...config }
  }) as never;

const httpError = (status: number) => new AxiosError("failed", "ERR", undefined, undefined, { status } as never);

beforeEach(() => {
  vi.resetAllMocks();
  scanner = new FakeScannerClient();
  client = new BitbucketScanProviderClient(scanner, "https://app.example.com");
});

describe("BitbucketScanProviderClient webhooks", () => {
  test("should register an inactive hook and activate it with the data source's ID on bind", async () => {
    http.post.mockResolvedValue({ data: { uuid: "{hook}" } });

    const credentials = await client.registerWebhook(dataSourceWith());
    await client.bindWebhook({ dataSource: dataSourceWith(), credentials });

    expect(http.post).toHaveBeenCalledWith(
      `${API}/workspaces/my%20space/hooks`,
      { description: "Infisical webhook for push events", url: HOOK_URL, active: false, events: ["repo:push"] },
      { headers }
    );
    expect(http.put).toHaveBeenCalledWith(
      `${API}/workspaces/my%20space/hooks/%7Bhook%7D`,
      {
        description: "Infisical webhook for push events",
        url: `${HOOK_URL}?dataSourceId=ds-1`,
        active: true,
        events: ["repo:push"],
        secret: credentials.webhookSecret
      },
      { headers }
    );
  });

  test("should leave the hook for the caller to remove when binding fails", async () => {
    http.put.mockRejectedValue(httpError(403));

    await expect(
      client.bindWebhook({ dataSource: dataSourceWith(), credentials: { webhookId: "h", webhookSecret: "s" } })
    ).rejects.toThrow("failed");
    expect(http.delete).not.toHaveBeenCalled();
  });

  test("should create an active hook in one call", async () => {
    http.post.mockResolvedValue({ data: { uuid: "h" } });

    const credentials = await client.createWebhook({ dataSource: dataSourceWith() });

    expect(credentials).toEqual({ webhookId: "h", webhookSecret: expect.any(String) as string });
    expect(http.post).toHaveBeenCalledWith(
      `${API}/workspaces/my%20space/hooks`,
      {
        description: "Infisical webhook for push events",
        url: `${HOOK_URL}?dataSourceId=ds-1`,
        active: true,
        events: ["repo:push"],
        secret: credentials.webhookSecret
      },
      { headers }
    );
    expect(http.put).not.toHaveBeenCalled();
  });

  test("should reject when Bitbucket refuses to create the hook", async () => {
    http.post.mockRejectedValue(httpError(403));

    await expect(client.createWebhook({ dataSource: dataSourceWith() })).rejects.toThrow("failed");
  });

  test("should delete the hook and only log a refusal", async () => {
    http.delete.mockRejectedValue(httpError(403));

    await client.removeWebhook({
      dataSource: dataSourceWith(),
      credentials: { webhookId: "{hook}", webhookSecret: "s" }
    });

    expect(http.delete).toHaveBeenCalledWith(`${API}/workspaces/my%20space/hooks/{hook}`, { headers });
    expect(logError).toHaveBeenCalledWith("teardown: Bitbucket - Failed to call delete on webhook [webhookId={hook}]");
  });
});

describe("BitbucketScanProviderClient resources", () => {
  test("should list one page of 100 repositories sorted by slug", async () => {
    http.get.mockResolvedValue({ data: { values: [{ full_name: "w/r", uuid: "{u}" }], next: `${API}/next` } });

    await expect(client.listResources(dataSourceWith())).resolves.toEqual([{ name: "w/r", externalId: "{u}" }]);
    expect(http.get.mock.calls).toEqual([[`${API}/repositories/my%20space?pagelen=100&sort=slug`, { headers }]]);
  });

  test("should look one repository up by its UUID", async () => {
    http.get.mockResolvedValue({ data: { full_name: "w/r" } });

    await expect(client.findResourceName({ dataSource: dataSourceWith(), externalId: "{u}" })).resolves.toBe("w/r");
    expect(http.get).toHaveBeenCalledWith(`${API}/repositories/my%20space/%7Bu%7D`, { headers });
  });

  test("should return undefined for a repository Bitbucket no longer has", async () => {
    http.get.mockRejectedValue(httpError(404));

    await expect(client.findResourceName({ dataSource: dataSourceWith(), externalId: "{u}" })).resolves.toBeUndefined();
  });

  test("should clone with the user's name and API token", async () => {
    http.get.mockImplementation(async (url: string) =>
      url === `${API}/user` ? { data: { username: "a user" } } : { data: { size: 10 } }
    );

    const path = await client.cloneResource({ dataSource: dataSourceWith(), resourceName: "w/r", folder: "/tmp/x" });

    expect(path).toBe("/tmp/x/repo.git");
    expect(http.get).toHaveBeenCalledWith(`${API}/repositories/w/r`, { headers });
    expect(scanner.clones).toEqual([
      { cloneUrl: "https://a%20user:tok@bitbucket.org/w/r.git", repoPath: "/tmp/x/repo.git" }
    ]);
  });

  test("should not clone a repository Bitbucket reports over the size limit", async () => {
    http.get.mockImplementation(async (url: string) =>
      url === `${API}/user` ? { data: { username: "u" } } : { data: { size: 5 * 1024 * 1024 } }
    );
    scanner.maxRepositorySizeMb = 1;

    await expect(
      client.cloneResource({ dataSource: dataSourceWith(), resourceName: "w/r", folder: "/tmp/x" })
    ).rejects.toThrow("exceeds the 1 MB scanning limit");
    expect(scanner.clones).toEqual([]);
  });

  test("should refuse an invalid repository name without a call", async () => {
    await expect(
      client.cloneResource({ dataSource: dataSourceWith(), resourceName: "w/r/x", folder: "/tmp/x" })
    ).rejects.toThrow("Invalid Bitbucket repository name");
    expect(http.get).not.toHaveBeenCalled();
  });
});

describe("BitbucketScanProviderClient.scanChanges", () => {
  const commit = {
    hash: "abc1234",
    message: "add key",
    date: "2026-01-01T00:00:00Z",
    author: { raw: "Ann <ann@example.com>" }
  };
  const scan = (config: Record<string, unknown> = {}, hash = commit.hash) =>
    client.scanChanges({
      dataSource: dataSourceWith(config),
      resourceName: "w/r",
      payload: { repository: { full_name: "w/r" }, push: { changes: [{ commits: [{ ...commit, hash }] }] } } as never
    });

  test("should scan the diff of each added or modified file", async () => {
    http.get.mockImplementation(async (url: string) =>
      url.includes("/diffstat/")
        ? {
            data: {
              values: [
                { status: "removed", old: { path: "gone" } },
                { status: "added", new: { path: "a.env" } }
              ]
            }
          }
        : { data: "@@ -0,0 +4,1 @@\n+key" }
    );
    scanner.findMatches = () => [
      { RuleID: "rule", StartLine: 2, EndLine: 2, StartColumn: 3, Secret: "s", Tags: [] } as never
    ];

    const { findings } = await scan();

    expect(http.get.mock.calls).toEqual([
      [`${API}/repositories/w%2Fr/diffstat/abc1234`, { headers }],
      [
        `${API}/repositories/w%2Fr/diff/abc1234`,
        { params: { path: "a.env" }, headers: { Authorization: AUTH }, responseType: "text", maxContentLength: -1 }
      ]
    ]);
    expect(findings).toEqual([
      expect.objectContaining({
        fingerprint: "abc1234:a.env:rule:4:3",
        details: expect.objectContaining({
          author: "Ann",
          email: "ann@example.com",
          link: "https://bitbucket.org/w/r/src/abc1234/a.env#lines-4"
        }) as unknown
      })
    ]);
  });

  test("should skip a merge commit when merge commits are not scanned", async () => {
    http.get.mockResolvedValue({ data: { parents: [{ hash: "a" }, { hash: "b" }] } });

    await expect(scan({ isScanMergeCommitsEnabled: false })).resolves.toEqual({ findings: [] });
    expect(http.get.mock.calls).toEqual([[`${API}/repositories/w%2Fr/commit/abc1234`, { headers }]]);
  });

  test("should refuse a commit hash that is not one", async () => {
    await expect(scan({}, "../x")).rejects.toThrow("Invalid commit hash");
    expect(http.get).not.toHaveBeenCalled();
  });
});
