import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { SecretScanningDataSource } from "./secret-scanning-enums";

export const SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP: Record<SecretScanningDataSource, AppConnectionProvider> = {
  [SecretScanningDataSource.GitHub]: AppConnectionProvider.GitHubRadar,
  [SecretScanningDataSource.Bitbucket]: AppConnectionProvider.Bitbucket,
  [SecretScanningDataSource.GitLab]: AppConnectionProvider.GitLab
};
