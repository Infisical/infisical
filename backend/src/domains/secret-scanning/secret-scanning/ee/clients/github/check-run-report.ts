import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { logger } from "@app/lib/logger";

import { TGitHubPullRequestScanMetadata } from "../../models/providers/github/github-secret-scanning-types";
import {
  completedPullRequestScanMetadata,
  PULL_REQUEST_CHECK_SKIP_ACTIONS
} from "../../models/providers/github/pull-request-check";
import { TScanReport, TScanReportCompletion } from "../../services/dependencies";
import {
  renderAnnotationBatches,
  renderCompletedCheckRun,
  renderFailedCheckRun,
  SCAN_CANCELLED_CHECK_RUN_RESULT,
  TCheckRunResult
} from "./check-run-rendering";
import { getInstallationOctokit, splitRepositoryFullName, TInstallationRepository } from "./installation-octokit";

// Reports a pull request's scan to the check run it was created for.
export class CheckRunReport implements TScanReport {
  constructor(
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly repository: TInstallationRepository,
    private readonly metadata: TGitHubPullRequestScanMetadata,
    private readonly findingsUrl?: string
  ) {}

  async start(): Promise<void> {
    const { installationId, repositoryFullName } = this.repository;
    const { checkRunId } = this.metadata;

    try {
      const octokit = await getInstallationOctokit(installationId, this.instanceConfigService);

      await octokit.checks.update({
        ...splitRepositoryFullName(repositoryFullName),
        check_run_id: checkRunId,
        status: "in_progress",
        started_at: new Date().toISOString()
      });
    } catch (error) {
      logger.warn(
        error,
        `secretScanningV2PullRequestScan: GitHub - failed to mark check run in progress [repository=${repositoryFullName}] [checkRunId=${checkRunId}]`
      );
    }
  }

  getCompletedScanMetadata(completion: TScanReportCompletion): TGitHubPullRequestScanMetadata {
    return completedPullRequestScanMetadata(this.metadata, completion);
  }

  // Judged on every finding in the pull request's commits, including ones an earlier push scan or check saved first.
  async complete({ findings, details }: TScanReportCompletion): Promise<void> {
    await this.tryClose(renderCompletedCheckRun({ findings, details, findingsUrl: this.findingsUrl }));
  }

  async fail(failure: { reason: string; isTimedOut?: boolean }): Promise<void> {
    await this.tryClose(renderFailedCheckRun(failure));
  }

  async cancel(): Promise<void> {
    await this.tryClose(SCAN_CANCELLED_CHECK_RUN_RESULT);
  }

  // The scan's outcome is already saved, so a check run that cannot be updated is logged rather than failing the scan.
  private async tryClose(result: TCheckRunResult): Promise<void> {
    try {
      await this.close(result);
    } catch (error) {
      logger.error(
        error,
        `secretScanningV2PullRequestScan: GitHub - failed to complete check run [repository=${this.repository.repositoryFullName}] [checkRunId=${this.metadata.checkRunId}] [conclusion=${result.conclusion}]`
      );
    }
  }

  private async close(result: TCheckRunResult): Promise<void> {
    const octokit = await getInstallationOctokit(this.repository.installationId, this.instanceConfigService);
    const target = {
      ...splitRepositoryFullName(this.repository.repositoryFullName),
      check_run_id: this.metadata.checkRunId
    };
    const output = { title: result.title, summary: result.summary };
    const [firstBatch = [], ...remainingBatches] = renderAnnotationBatches(result);

    await octokit.checks.update({
      ...target,
      status: "completed",
      conclusion: result.conclusion,
      completed_at: new Date().toISOString(),
      output: { ...output, annotations: firstBatch },
      ...(result.offerSkipActions
        ? {
            actions: Object.entries(PULL_REQUEST_CHECK_SKIP_ACTIONS).map(([identifier, { label, description }]) => ({
              identifier,
              label,
              description
            }))
          }
        : {})
    });

    // Annotations sent in later updates are appended to the ones already on the check run.
    for (const annotations of remainingBatches) {
      // eslint-disable-next-line no-await-in-loop
      await octokit.checks.update({ ...target, output: { ...output, annotations } });
    }
  }
}
