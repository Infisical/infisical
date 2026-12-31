import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";

import { TGitHubChecksClient } from "../../services/dependencies";
import { getInstallationOctokit, splitRepositoryFullName, TInstallationRepository } from "./installation-octokit";

const PULL_REQUEST_CHECK_NAME = "Infisical Secret Scanning";

export class GitHubChecksClient implements TGitHubChecksClient {
  constructor(private readonly instanceConfigService: TInstanceConfigService) {}

  async createCheckRun({
    installationId,
    repositoryFullName,
    headSha,
    scanId,
    detailsUrl
  }: TInstallationRepository & { headSha: string; scanId: string; detailsUrl?: string }): Promise<number> {
    const octokit = await getInstallationOctokit(installationId, this.instanceConfigService);

    const { data } = await octokit.checks.create({
      ...splitRepositoryFullName(repositoryFullName),
      name: PULL_REQUEST_CHECK_NAME,
      head_sha: headSha,
      external_id: scanId,
      status: "queued",
      ...(detailsUrl ? { details_url: detailsUrl } : {})
    });

    return data.id;
  }

  // Named like the scan's check, so a required check doesn't block the pull request: `skipped` passes branch protection.
  // Checks belong to the commit, not the pull request, and the newest run with our name is the one GitHub counts, so a
  // commit that already has one keeps its result.
  async createSkippedCheckRun({
    installationId,
    repositoryFullName,
    headSha,
    title,
    summary
  }: TInstallationRepository & { headSha: string; title: string; summary: string }): Promise<boolean> {
    const octokit = await getInstallationOctokit(installationId, this.instanceConfigService);
    const repository = splitRepositoryFullName(repositoryFullName);

    const { data: existing } = await octokit.checks.listForRef({
      ...repository,
      ref: headSha,
      check_name: PULL_REQUEST_CHECK_NAME,
      app_id: await this.getAppId(),
      per_page: 1
    });

    if (existing.total_count > 0) return false;

    await octokit.checks.create({
      ...repository,
      name: PULL_REQUEST_CHECK_NAME,
      head_sha: headSha,
      status: "completed",
      conclusion: "skipped",
      completed_at: new Date().toISOString(),
      output: { title, summary }
    });

    return true;
  }

  // A suite holds one app's check runs for one commit, so there is no app to filter by.
  async findLatestExternalIdInSuite({
    installationId,
    repositoryFullName,
    checkSuiteId
  }: TInstallationRepository & { checkSuiteId: number }): Promise<string | null> {
    const octokit = await getInstallationOctokit(installationId, this.instanceConfigService);

    const { data } = await octokit.checks.listForSuite({
      ...splitRepositoryFullName(repositoryFullName),
      check_suite_id: checkSuiteId,
      check_name: PULL_REQUEST_CHECK_NAME,
      filter: "latest"
    });

    return data.check_runs.length ? data.check_runs[0].external_id : null;
  }

  // `latest` returns only the newest of our check runs on the commit, so a re-run's replaces the one it re-ran.
  async findLatestExternalIdOnCommit({
    installationId,
    repositoryFullName,
    commitSha
  }: TInstallationRepository & { commitSha: string }): Promise<string | null> {
    const octokit = await getInstallationOctokit(installationId, this.instanceConfigService);

    const { data } = await octokit.checks.listForRef({
      ...splitRepositoryFullName(repositoryFullName),
      ref: commitSha,
      check_name: PULL_REQUEST_CHECK_NAME,
      app_id: await this.getAppId(),
      filter: "latest",
      per_page: 1
    });

    return data.check_runs.length ? data.check_runs[0].external_id : null;
  }

  private async getAppId(): Promise<number> {
    const { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID } = await this.instanceConfigService.getOverridableEnv();
    return Number(INF_APP_CONNECTION_GITHUB_RADAR_APP_ID);
  }
}
