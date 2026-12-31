import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { SecretScanningDataSource } from "../../secret-scanning-enums";
import { TGitHubDataSourceListItem } from "./github-secret-scanning-types";

export const GITHUB_SECRET_SCANNING_DATA_SOURCE_LIST_OPTION: TGitHubDataSourceListItem = {
  name: "GitHub",
  type: SecretScanningDataSource.GitHub,
  connection: AppConnectionProvider.GitHubRadar
};
