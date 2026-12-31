import { BITBUCKET_SECRET_SCANNING_DATA_SOURCE_LIST_OPTION } from "./providers/bitbucket/bitbucket-secret-scanning-constants";
import { GITHUB_SECRET_SCANNING_DATA_SOURCE_LIST_OPTION } from "./providers/github/github-secret-scanning-constants";
import { GITLAB_SECRET_SCANNING_DATA_SOURCE_LIST_OPTION } from "./providers/gitlab/gitlab-secret-scanning-constants";
import { SecretScanningDataSource } from "./secret-scanning-enums";
import { TSecretScanningDataSourceListItem } from "./secret-scanning-types";

const LIST_OPTIONS: Record<SecretScanningDataSource, TSecretScanningDataSourceListItem> = {
  [SecretScanningDataSource.GitHub]: GITHUB_SECRET_SCANNING_DATA_SOURCE_LIST_OPTION,
  [SecretScanningDataSource.Bitbucket]: BITBUCKET_SECRET_SCANNING_DATA_SOURCE_LIST_OPTION,
  [SecretScanningDataSource.GitLab]: GITLAB_SECRET_SCANNING_DATA_SOURCE_LIST_OPTION
};

export const listSecretScanningDataSourceOptions = (): TSecretScanningDataSourceListItem[] =>
  Object.values(LIST_OPTIONS).sort((a, b) => a.name.localeCompare(b.name));
