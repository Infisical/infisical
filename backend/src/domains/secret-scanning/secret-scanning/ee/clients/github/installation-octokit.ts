import { ProbotOctokit } from "probot";

import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";

export type TGitHubOctokit = InstanceType<typeof ProbotOctokit>;

export type TInstallationRepository = { installationId: string; repositoryFullName: string };

// Without a throttle ID of its own, every instance in the process shares one throttle, which is what keeps scans running
// at once within GitHub's rate limits.
export const getInstallationOctokit = async (
  installationId: string,
  instanceConfigService: TInstanceConfigService
): Promise<TGitHubOctokit> => {
  const { INF_APP_CONNECTION_GITHUB_RADAR_APP_ID, INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY } =
    await instanceConfigService.getOverridableEnv();

  return new ProbotOctokit({
    auth: {
      appId: INF_APP_CONNECTION_GITHUB_RADAR_APP_ID,
      privateKey: INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY,
      installationId
    }
  });
};

export const splitRepositoryFullName = (repositoryFullName: string) => {
  const [owner, repo] = repositoryFullName.split("/");
  return { owner, repo };
};
