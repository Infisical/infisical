import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretScanningDataSource } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-enums";

export const SECRET_SCANNING_DATA_SOURCE_NAME_MAP: Record<SecretScanningDataSource, string> = {
  [SecretScanningDataSource.GitHub]: "GitHub",
  [SecretScanningDataSource.Bitbucket]: "Bitbucket",
  [SecretScanningDataSource.GitLab]: "GitLab"
};

export const SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP: Record<SecretScanningDataSource, AppConnectionProvider> = {
  [SecretScanningDataSource.GitHub]: AppConnectionProvider.GitHubRadar,
  [SecretScanningDataSource.Bitbucket]: AppConnectionProvider.Bitbucket,
  [SecretScanningDataSource.GitLab]: AppConnectionProvider.GitLab
};

export const AUTO_SYNC_DESCRIPTION_HELPER: Record<SecretScanningDataSource, { verb: string; noun: string }> = {
  [SecretScanningDataSource.GitHub]: { verb: "push", noun: "repositories" },
  [SecretScanningDataSource.Bitbucket]: { verb: "push", noun: "repositories" },
  [SecretScanningDataSource.GitLab]: { verb: "push", noun: "projects" }
};
