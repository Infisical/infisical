import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";

import { DataSource } from "../../models/data-source";
import { Scan } from "../../models/scan";
import { TSecretMatch } from "../../models/scan-match";
import { SecretScanningDataSource, SecretScanningScanTrigger } from "../../models/secret-scanning-enums";
import { TRealtimeScanPayload, TSecretScanningConnectedDataSource } from "../../models/secret-scanning-types";
import { FakeScannerClient } from "../../testing/fake-scanner-client";
import { GitHubScanProviderClient } from "./client";

const INSTALLATION_ID = "100";

const request = vi.fn();
const createInstallationAccessToken = vi.fn();
const reposGet = vi.fn();
const getCommit = vi.fn();
const getContent = vi.fn();
const compareCommitsWithBasehead = vi.fn();
const checksUpdate = vi.fn();
const octokitOptions = vi.fn<(options: { auth: { installationId: string } }) => void>();
const listRepositories = vi.fn();

vi.mock("probot", () => ({
  ProbotOctokit: vi.fn(function MockProbotOctokit(options: { auth: { installationId: string } }) {
    octokitOptions(options);
    return {
      request,
      apps: { createInstallationAccessToken },
      repos: { get: reposGet, getCommit, getContent, compareCommitsWithBasehead },
      checks: { update: checksUpdate }
    };
  })
}));

vi.mock("@app/domains/platform/app-connections/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/domains/platform/app-connections/ce/module")>()),
  GitHubRadarClient: vi.fn(function MockGitHubRadarClient() {
    return { listRepositories };
  })
}));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const buildDataSource = (config: unknown = {}) =>
  ({
    id: "ds-1",
    name: "github",
    config,
    connection: { credentials: { installationId: INSTALLATION_ID } }
  }) as TSecretScanningConnectedDataSource;

const pushPayload = {
  repository: { id: 42, full_name: "acme/api" },
  commits: [
    {
      id: "c".repeat(40),
      author: { name: "Dev", email: null },
      timestamp: "2026-10-28T00:00:00Z",
      message: "add token"
    }
  ]
} as unknown as TRealtimeScanPayload;

const pullRequestPayload = {
  installationId: "200",
  repository: { id: 42, full_name: "acme/api" },
  pullRequest: { number: 7, baseSha: "base", headSha: "head" },
  checkRunId: 99
} as unknown as TRealtimeScanPayload;

const setup = () => {
  const scannerClient = new FakeScannerClient();
  const client = new GitHubScanProviderClient(
    new FakeInstanceConfigService({
      env: { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID: "1", INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY: "key" }
    }),
    scannerClient
  );
  return { client, scannerClient };
};

const usedInstallationIds = () => octokitOptions.mock.calls.map(([{ auth }]) => auth.installationId);

beforeEach(() => {
  vi.resetAllMocks();
});

describe("GitHubScanProviderClient.listResources", () => {
  test("should name repositories by their full name", async () => {
    // Setup
    listRepositories.mockResolvedValue([{ id: 42, full_name: "acme/api" }]);

    // Assert
    await expect(setup().client.listResources(buildDataSource())).resolves.toEqual([
      { name: "acme/api", externalId: "42" }
    ]);
  });
});

describe("GitHubScanProviderClient.findResourceName", () => {
  const notFound = Object.assign(new Error("Not Found"), { status: 404 });

  const respond = (installation: { id: number } | Error) =>
    request.mockImplementation(async (route: string) => {
      if (route === "GET /repositories/{repository_id}") {
        return { data: { full_name: "acme/renamed", name: "renamed", owner: { login: "acme" } } };
      }
      if (installation instanceof Error) throw installation;
      return { data: installation };
    });

  const findResourceName = () => setup().client.findResourceName({ dataSource: buildDataSource(), externalId: "42" });

  test("should return the current name of a repository in the installation", async () => {
    // Setup
    respond({ id: Number(INSTALLATION_ID) });

    // Action
    const name = await findResourceName();

    // Assert
    expect(name).toBe("acme/renamed");
    expect(request.mock.calls).toEqual([
      ["GET /repositories/{repository_id}", { repository_id: "42" }],
      ["GET /repos/{owner}/{repo}/installation", { owner: "acme", repo: "renamed" }]
    ]);
  });

  test.each([
    ["a public repository that no installation holds", notFound],
    ["a public repository that another installation holds", { id: 999 }]
  ])("should leave out %s, which the installation token can still read", async (_name, installation) => {
    // Setup
    respond(installation);

    // Assert
    await expect(findResourceName()).resolves.toBeUndefined();
  });

  test("should leave out a repository the installation token can't read", async () => {
    // Setup
    request.mockRejectedValue(notFound);

    // Assert
    await expect(findResourceName()).resolves.toBeUndefined();
  });

  test("should throw any other failure, so an outage never reads as a missing repository", async () => {
    // Setup
    respond(Object.assign(new Error("Bad gateway"), { status: 502 }));

    // Assert
    await expect(findResourceName()).rejects.toThrow("Bad gateway");
  });
});

describe("GitHubScanProviderClient.cloneResource", () => {
  const cloneResource = ({ client }: { client: GitHubScanProviderClient }, resourceName = "acme/api") =>
    client.cloneResource({ dataSource: buildDataSource(), resourceName, folder: "/tmp/scan" });

  beforeEach(() => {
    createInstallationAccessToken.mockResolvedValue({ data: { token: "token" } });
    reposGet.mockResolvedValue({ data: { size: 2048 } });
  });

  test("should clone with an installation token and return the clone's path", async () => {
    // Setup
    const context = setup();

    // Action
    const path = await cloneResource(context);

    // Assert
    expect(path).toBe("/tmp/scan/repo.git");
    expect(createInstallationAccessToken).toHaveBeenCalledWith({ installation_id: 100 });
    expect(reposGet).toHaveBeenCalledWith({ owner: "acme", repo: "api" });
    expect(context.scannerClient.clones).toEqual([
      { cloneUrl: "https://x-access-token:token@github.com/acme/api.git", repoPath: "/tmp/scan/repo.git" }
    ]);
  });

  test("should refuse a repository over the size limit before cloning it, reading GitHub's size as KB", async () => {
    // Setup
    const context = setup();
    context.scannerClient.maxRepositorySizeMb = 1;

    // Assert
    await expect(cloneResource(context)).rejects.toThrow('"acme/api" is 2 MB, which exceeds the 1 MB scanning limit.');
    expect(context.scannerClient.clones).toEqual([]);
  });

  test("should refuse a name that isn't a repository's, which would end up in the clone URL", async () => {
    // Setup
    const context = setup();

    // Assert
    await expect(cloneResource(context, "acme/api@evil.example")).rejects.toThrow("Invalid GitHub repository name");
    expect(context.scannerClient.clones).toEqual([]);
  });
});

describe("GitHubScanProviderClient.scanChanges", () => {
  const files = [{ status: "added", filename: "a.txt", patch: "@@ -0,0 +1 @@\n+secret" }];

  test("should scan a push's commits as the data source's installation, with no details", async () => {
    // Setup
    const { client, scannerClient } = setup();
    getCommit.mockResolvedValue({ data: { files } });
    scannerClient.findMatches = () => [
      { RuleID: "rule", StartLine: 2, EndLine: 2, StartColumn: 1, Secret: "secret" } as TSecretMatch
    ];

    // Action
    const result = await client.scanChanges({
      dataSource: buildDataSource(),
      resourceName: "acme/api",
      payload: pushPayload,
      config: { path: "/tmp/scan/infisical-scan.toml", content: "" }
    });

    // Assert
    expect(usedInstallationIds()).toEqual([INSTALLATION_ID]);
    expect(scannerClient.contentScans[0].configPath).toBe("/tmp/scan/infisical-scan.toml");
    expect(result).toEqual({
      findings: [
        expect.objectContaining({
          fingerprint: `${"c".repeat(40)}:a.txt:rule:1:1`,
          secretValue: "secret",
          details: expect.objectContaining({
            author: "Dev",
            email: "",
            date: "2026-10-28T00:00:00Z",
            message: "add token"
          }) as unknown
        })
      ]
    });
  });

  test.each([
    ["skip a push's merge commits when the data source does", { isScanMergeCommitsEnabled: false }, 0],
    ["scan a push's merge commits when the config was saved before the setting existed", {}, 1]
  ])("should %s", async (_name, config, scanCount) => {
    // Setup
    const { client, scannerClient } = setup();
    getCommit.mockResolvedValue({ data: { parents: [{ sha: "e" }, { sha: "f" }], files } });

    // Action
    await client.scanChanges({
      dataSource: buildDataSource(config),
      resourceName: "acme/api",
      payload: pushPayload
    });

    // Assert
    expect(scannerClient.contentScans).toHaveLength(scanCount);
  });

  test("should scan what it can of a push when a file can't be read", async () => {
    // Setup
    const { client, scannerClient } = setup();
    getCommit.mockResolvedValue({
      data: { files: [{ status: "added", filename: "big.txt", additions: 1 }, ...files] }
    });
    getContent.mockRejectedValue(new Error("Bad gateway"));

    // Action
    await client.scanChanges({ dataSource: buildDataSource(), resourceName: "acme/api", payload: pushPayload });

    // Assert
    expect(scannerClient.contentScans.map(({ contents }) => contents)).toEqual([["\nsecret"]]);
  });
});

describe("GitHubScanProviderClient.scanChanges for a pull request", () => {
  test("should scan as the installation in the payload, and return what the scan covered", async () => {
    // Setup
    const { client, scannerClient } = setup();
    scannerClient.version = null;
    compareCommitsWithBasehead.mockResolvedValue({
      data: {
        total_commits: 2,
        commits: [["a"], ["b", "c"]].map((parents, index) => ({
          sha: `sha-${index}`,
          parents: parents.map((sha) => ({ sha })),
          commit: { author: { name: "Dev", email: "dev@example.com", date: "" }, message: "m" }
        }))
      }
    });
    getCommit.mockResolvedValue({
      data: { parents: [], files: [{ status: "added", filename: "a.txt", patch: "@@ -0,0 +1 @@\n+secret" }] }
    });
    scannerClient.findMatches = () => [
      { RuleID: "rule", StartLine: 2, EndLine: 2, StartColumn: 1, Secret: "secret" } as TSecretMatch
    ];

    // Action
    const { findings, details } = await client.scanChanges({
      dataSource: buildDataSource({ isScanMergeCommitsEnabled: false }),
      resourceName: "acme/api",
      payload: pullRequestPayload
    });

    // Assert
    expect(usedInstallationIds()).toEqual(["200"]);
    expect(findings.map(({ fingerprint }) => fingerprint)).toEqual(["sha-0:a.txt:rule:1:1"]);
    expect(details).toEqual({
      scannedCommitCount: 1,
      totalCommitCount: 2,
      skippedMergeCommitCount: 1,
      covered: undefined,
      oversizedFiles: [],
      truncatedCommitShas: [],
      scanSettingsDigest: undefined
    });
  });
});

describe("GitHubScanProviderClient.getInstallationId", () => {
  test("should be the connection's installation", () => {
    expect(setup().client.getInstallationId(buildDataSource().connection)).toBe(INSTALLATION_ID);
  });
});

describe("GitHubScanProviderClient webhooks", () => {
  test("should register nothing, as events come through the app installation", async () => {
    // Setup
    const { client } = setup();

    // Assert
    await expect(client.registerWebhook()).resolves.toBeUndefined();
    await expect(client.createWebhook()).resolves.toBeUndefined();
    expect("updateWebhook" in client).toBe(false);
  });
});

describe("GitHubScanProviderClient.getRealtimeScanReport", () => {
  test("should report a pull request scan to its check run, from the job payload alone", async () => {
    // Action
    await setup().client.getRealtimeScanReport(pullRequestPayload)?.cancel();

    // Assert
    expect(usedInstallationIds()).toEqual(["200"]);
    expect(checksUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "acme", repo: "api", check_run_id: 99, conclusion: "cancelled" })
    );
  });

  test("should have no report for a push", () => {
    expect(setup().client.getRealtimeScanReport(pushPayload)).toBeUndefined();
  });
});

describe("GitHubScanProviderClient.getScanReport", () => {
  const metadata = { pullRequestNumber: 7, baseSha: "base", headSha: "head", checkRunId: 99 };

  const buildScan = (trigger = SecretScanningScanTrigger.PullRequest) =>
    Scan.createReported({ id: "scan-1", resourceId: "resource-1", trigger, metadata });

  const buildSavedDataSource = (externalId: string | null) =>
    DataSource.restore({ type: SecretScanningDataSource.GitHub, externalId } as Parameters<
      typeof DataSource.restore
    >[0]);

  test("should close the check run a saved pull request scan was created for", async () => {
    // Setup
    const report = setup().client.getScanReport({
      scan: buildScan(),
      dataSource: buildSavedDataSource("300"),
      resourceName: "acme/renamed"
    });

    // Action
    await report?.fail({ reason: "Stuck.", isTimedOut: true });

    // Assert
    expect(usedInstallationIds()).toEqual(["300"]);
    expect(checksUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "acme", repo: "renamed", check_run_id: 99, conclusion: "timed_out" })
    );
  });

  test.each([
    ["a push scan", buildScan(SecretScanningScanTrigger.Push), "300"],
    ["a data source that was disconnected", buildScan(), null]
  ])("should have no report for %s", (_name, scan, externalId) => {
    expect(
      setup().client.getScanReport({
        scan,
        dataSource: buildSavedDataSource(externalId),
        resourceName: "acme/api"
      })
    ).toBeUndefined();
  });
});
