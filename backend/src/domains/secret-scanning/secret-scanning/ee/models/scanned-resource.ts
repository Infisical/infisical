import { TBitbucketPushEvent } from "./providers/bitbucket/bitbucket-secret-scanning-types";
import { TQueueGitHubResourceDiffScan } from "./providers/github/github-secret-scanning-types";
import { TGitLabDataSourcePushEventPayload } from "./providers/gitlab/gitlab-secret-scanning-types";
import { SecretScanningDataSource } from "./secret-scanning-enums";
import { TRealtimeScanPayload } from "./secret-scanning-types";

// A repository or project as the provider names it.
export type TProviderResource = { externalId: string; name: string };

export const getScannedResource = (
  dataSourceType: SecretScanningDataSource,
  payload: TRealtimeScanPayload
): TProviderResource => {
  switch (dataSourceType) {
    case SecretScanningDataSource.GitHub: {
      const { repository } = payload as TQueueGitHubResourceDiffScan["payload"];
      return { name: repository.full_name, externalId: repository.id.toString() };
    }
    case SecretScanningDataSource.GitLab: {
      const { project } = payload as TGitLabDataSourcePushEventPayload;
      return { name: project.path_with_namespace, externalId: project.id.toString() };
    }
    case SecretScanningDataSource.Bitbucket: {
      const { repository } = payload as TBitbucketPushEvent;
      return { name: repository.full_name, externalId: repository.uuid };
    }
    default:
      throw new Error(`Unhandled Secret Scanning Data Source type: ${dataSourceType as string}`);
  }
};
