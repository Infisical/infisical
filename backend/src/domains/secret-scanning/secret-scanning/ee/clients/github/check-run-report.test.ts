import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { logger } from "@app/lib/logger";

import { TScannedLocation } from "../../models/scan-match";
import { SecretScanningFindingStatus } from "../../models/secret-scanning-enums";
import { CheckRunReport } from "./check-run-report";

type TCheckRunUpdate = {
  conclusion?: string;
  output: { annotations: { message: string; path: string; annotation_level: string }[] };
  actions?: { identifier: string }[];
};

const checksUpdate = vi.fn<(params: TCheckRunUpdate) => Promise<void>>();

vi.mock("probot", () => ({
  ProbotOctokit: vi.fn(function MockProbotOctokit() {
    return { checks: { update: checksUpdate } };
  })
}));

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const SECRET_VALUE = "ghp_secretvalue1234567890";

// Built like a saved location: the commit message, which its details keep, can hold the secret.
const buildFinding = (index: number): TScannedLocation => ({
  id: `${index}`.padStart(8, "0").concat("-0000-4000-8000-000000000000"),
  status: SecretScanningFindingStatus.Unresolved,
  isNew: true,
  rule: "github-pat",
  fingerprint: `abc123:config-${index}.ts:github-pat:${index + 1}:4`,
  details: {
    description: "GitHub Personal Access Token.",
    startLine: index + 1,
    endLine: index + 1,
    file: `config-${index}.ts`,
    link: `https://github.com/acme/api/blob/abc123/config-${index}.ts#L${index + 1}`,
    commit: "abc123def4567890",
    message: `add token ${SECRET_VALUE}`,
    match: SECRET_VALUE,
    secret: SECRET_VALUE
  }
});

const details = { scannedCommitCount: 1, totalCommitCount: 1, oversizedFiles: [], truncatedCommitShas: [] };

const createReport = () =>
  new CheckRunReport(
    new FakeInstanceConfigService(),
    { installationId: "1", repositoryFullName: "acme/api" },
    { pullRequestNumber: 7, baseSha: "base", headSha: "head", checkRunId: 99 },
    "https://app.infisical.com/findings"
  );

beforeEach(() => {
  vi.resetAllMocks();
});

describe("CheckRunReport.start", () => {
  test("should mark the check run in progress", async () => {
    // Action
    await createReport().start();

    // Assert
    expect(checksUpdate).toHaveBeenCalledWith({
      owner: "acme",
      repo: "api",
      check_run_id: 99,
      status: "in_progress",
      started_at: expect.any(String) as string
    });
  });

  test("should only log a check run that can't be updated", async () => {
    // Setup
    const error = new Error("Bad gateway");
    checksUpdate.mockRejectedValue(error);

    // Action
    await createReport().start();

    // Assert
    expect(logger.warn).toHaveBeenCalledWith(
      error,
      "secretScanningV2PullRequestScan: GitHub - failed to mark check run in progress [repository=acme/api] [checkRunId=99]"
    );
  });
});

describe("CheckRunReport.complete", () => {
  test("should complete the check run and send annotations in batches of 50, without the secret", async () => {
    // Setup
    const findings = Array.from({ length: 120 }, (_, index) => buildFinding(index));

    // Action
    await createReport().complete({ findings, details });

    // Assert
    const [first, second, third] = checksUpdate.mock.calls.map(([params]) => params);
    expect(checksUpdate).toHaveBeenCalledTimes(3);
    expect(first).toMatchObject({
      check_run_id: 99,
      status: "completed",
      conclusion: "failure",
      completed_at: expect.any(String) as string
    });
    expect([first, second, third].map((params) => params.output.annotations.length)).toEqual([50, 50, 20]);
    expect(second).toEqual({
      owner: "acme",
      repo: "api",
      check_run_id: 99,
      output: { ...first.output, annotations: expect.any(Array) as unknown[] }
    });
    expect(JSON.stringify(checksUpdate.mock.calls)).not.toContain(SECRET_VALUE);
  });

  test("should offer the skip actions on a check that failed on findings", async () => {
    // Action
    await createReport().complete({ findings: [buildFinding(0)], details });

    // Assert
    expect(checksUpdate.mock.calls[0][0].actions).toEqual([
      {
        identifier: "false-positive",
        label: "Skip: False positive",
        description: "Mark the findings as false positives"
      },
      { identifier: "ignore", label: "Skip: Ignore", description: "Ignore the findings" }
    ]);
  });

  test("should offer no actions on a check that passed", async () => {
    // Action
    await createReport().complete({ findings: [], details });

    // Assert
    expect(checksUpdate).toHaveBeenCalledTimes(1);
    expect(checksUpdate.mock.calls[0][0]).toMatchObject({ conclusion: "success", output: { annotations: [] } });
    expect(checksUpdate.mock.calls[0][0]).not.toHaveProperty("actions");
  });

  test("should mark each file it couldn't scan with a warning annotation", async () => {
    // Setup
    const oversizedFiles = [{ commitSha: "a".repeat(40), filename: "data/app-logs.log" }];

    // Action
    await createReport().complete({ findings: [buildFinding(0)], details: { ...details, oversizedFiles } });

    // Assert
    const { annotations } = checksUpdate.mock.calls[0][0].output;
    expect(annotations.map((annotation) => annotation.annotation_level)).toEqual(["failure", "warning"]);
    expect(annotations[1]).toMatchObject({ path: "data/app-logs.log" });
    expect(annotations[1].message).toContain("commit aaaaaaa");
  });

  test("should only log a check run that can't be updated", async () => {
    // Setup
    const error = new Error("Bad gateway");
    checksUpdate.mockRejectedValue(error);

    // Action
    await createReport().complete({ findings: [], details });

    // Assert
    expect(logger.error).toHaveBeenCalledWith(
      error,
      "secretScanningV2PullRequestScan: GitHub - failed to complete check run [repository=acme/api] [checkRunId=99] [conclusion=success]"
    );
  });
});

describe("CheckRunReport.fail", () => {
  test.each([
    [undefined, "failure"],
    [true, "timed_out"]
  ])("should close the check run when isTimedOut is %s", async (isTimedOut, conclusion) => {
    // Action
    await createReport().fail({ reason: "Out of disk.", isTimedOut });

    // Assert
    expect(checksUpdate).toHaveBeenCalledTimes(1);
    expect(checksUpdate.mock.calls[0][0]).toMatchObject({ status: "completed", conclusion });
  });
});

describe("CheckRunReport.cancel", () => {
  test("should close the check run as cancelled", async () => {
    // Action
    await createReport().cancel();

    // Assert
    expect(checksUpdate.mock.calls[0][0]).toMatchObject({ status: "completed", conclusion: "cancelled" });
  });
});

describe("CheckRunReport.getCompletedScanMetadata", () => {
  test("should add the scan's findings to what the scan started with, without calling GitHub", () => {
    // Action
    const metadata = createReport().getCompletedScanMetadata({ findings: [buildFinding(0)], details });

    // Assert
    expect(metadata).toEqual({
      pullRequestNumber: 7,
      baseSha: "base",
      headSha: "head",
      checkRunId: 99,
      findingIds: ["00000000-0000-4000-8000-000000000000"]
    });
    expect(checksUpdate).not.toHaveBeenCalled();
  });
});
