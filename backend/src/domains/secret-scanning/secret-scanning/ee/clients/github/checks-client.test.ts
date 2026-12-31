import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";

import { GitHubChecksClient } from "./checks-client";

const checksCreate = vi.fn();
const checksListForRef = vi.fn();
const checksListForSuite = vi.fn();
const octokitOptions = vi.fn();

vi.mock("probot", () => ({
  ProbotOctokit: vi.fn(function MockProbotOctokit(options: unknown) {
    octokitOptions(options);
    return { checks: { create: checksCreate, listForRef: checksListForRef, listForSuite: checksListForSuite } };
  })
}));

const repository = { installationId: "100", repositoryFullName: "acme/api" };
const HEAD_SHA = "b".repeat(40);

const createClient = () =>
  new GitHubChecksClient(
    new FakeInstanceConfigService({
      env: { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID: "1", INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY: "key" }
    })
  );

beforeEach(() => {
  vi.resetAllMocks();
});

describe("GitHubChecksClient.createCheckRun", () => {
  test("should queue a check that names its scan, as the installation", async () => {
    // Setup
    checksCreate.mockResolvedValue({ data: { id: 7 } });

    // Action
    const checkRunId = await createClient().createCheckRun({
      ...repository,
      headSha: HEAD_SHA,
      scanId: "scan-1",
      detailsUrl: "https://app.infisical.com/findings"
    });

    // Assert
    expect(checkRunId).toBe(7);
    expect(octokitOptions).toHaveBeenCalledWith({ auth: { appId: "1", privateKey: "key", installationId: "100" } });
    expect(checksCreate).toHaveBeenCalledWith({
      owner: "acme",
      repo: "api",
      name: "Infisical Secret Scanning",
      head_sha: HEAD_SHA,
      external_id: "scan-1",
      status: "queued",
      details_url: "https://app.infisical.com/findings"
    });
  });

  test("should leave out the details link when there is none", async () => {
    // Setup
    checksCreate.mockResolvedValue({ data: { id: 7 } });

    // Action
    await createClient().createCheckRun({ ...repository, headSha: HEAD_SHA, scanId: "scan-1" });

    // Assert
    expect(checksCreate.mock.calls[0][0]).not.toHaveProperty("details_url");
  });
});

describe("GitHubChecksClient.createSkippedCheckRun", () => {
  const input = { ...repository, headSha: HEAD_SHA, title: "Fork not scanned", summary: "summary" };

  test("should create a skipped check under the scan's check name", async () => {
    // Setup
    checksListForRef.mockResolvedValue({ data: { total_count: 0, check_runs: [] } });

    // Action
    const isCreated = await createClient().createSkippedCheckRun(input);

    // Assert
    expect(isCreated).toBe(true);
    expect(checksListForRef).toHaveBeenCalledWith({
      owner: "acme",
      repo: "api",
      ref: HEAD_SHA,
      check_name: "Infisical Secret Scanning",
      app_id: 1,
      per_page: 1
    });
    expect(checksCreate).toHaveBeenCalledWith({
      owner: "acme",
      repo: "api",
      name: "Infisical Secret Scanning",
      head_sha: HEAD_SHA,
      status: "completed",
      conclusion: "skipped",
      completed_at: expect.any(String) as string,
      output: { title: "Fork not scanned", summary: "summary" }
    });
  });

  test("should leave a commit that a scan already reported on alone", async () => {
    // Setup
    checksListForRef.mockResolvedValue({ data: { total_count: 1, check_runs: [{ id: 7 }] } });

    // Action
    const isCreated = await createClient().createSkippedCheckRun(input);

    // Assert
    expect(isCreated).toBe(false);
    expect(checksCreate).not.toHaveBeenCalled();
  });
});

describe("GitHubChecksClient.findLatestExternalIdInSuite", () => {
  test("should ask for the newest check run of ours in the suite", async () => {
    // Setup
    checksListForSuite.mockResolvedValue({ data: { check_runs: [{ external_id: "scan-1" }] } });

    // Action
    const externalId = await createClient().findLatestExternalIdInSuite({ ...repository, checkSuiteId: 5 });

    // Assert
    expect(externalId).toBe("scan-1");
    expect(checksListForSuite).toHaveBeenCalledWith({
      owner: "acme",
      repo: "api",
      check_suite_id: 5,
      check_name: "Infisical Secret Scanning",
      filter: "latest"
    });
  });

  test("should return null when the suite has no check of ours", async () => {
    // Setup
    checksListForSuite.mockResolvedValue({ data: { check_runs: [] } });

    // Assert
    await expect(createClient().findLatestExternalIdInSuite({ ...repository, checkSuiteId: 5 })).resolves.toBeNull();
  });
});

describe("GitHubChecksClient.findLatestExternalIdOnCommit", () => {
  test("should ask for the newest check run of our app on the commit", async () => {
    // Setup
    checksListForRef.mockResolvedValue({ data: { check_runs: [{ external_id: "scan-1" }] } });

    // Action
    const externalId = await createClient().findLatestExternalIdOnCommit({ ...repository, commitSha: HEAD_SHA });

    // Assert
    expect(externalId).toBe("scan-1");
    expect(checksListForRef).toHaveBeenCalledWith({
      owner: "acme",
      repo: "api",
      ref: HEAD_SHA,
      check_name: "Infisical Secret Scanning",
      app_id: 1,
      filter: "latest",
      per_page: 1
    });
  });

  test("should return null when the commit has no check of ours", async () => {
    // Setup
    checksListForRef.mockResolvedValue({ data: { check_runs: [] } });

    // Assert
    await expect(
      createClient().findLatestExternalIdOnCommit({ ...repository, commitSha: HEAD_SHA })
    ).resolves.toBeNull();
  });
});
