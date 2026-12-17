import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretScanningDataSource } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-enums";
import { TSecretScanningDataSourceListItem } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-types";

export const GITHUB_SECRET_SCANNING_DATA_SOURCE_LIST_OPTION: TSecretScanningDataSourceListItem = {
  name: "GitHub",
  type: SecretScanningDataSource.GitHub,
  connection: AppConnectionProvider.GitHubRadar
};
