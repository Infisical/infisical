import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { SecretScanningDataSource } from "../../secret-scanning-enums";
import { TGitLabDataSourceListItem } from "./gitlab-secret-scanning-types";

export const GITLAB_SECRET_SCANNING_DATA_SOURCE_LIST_OPTION: TGitLabDataSourceListItem = {
  name: "GitLab",
  type: SecretScanningDataSource.GitLab,
  connection: AppConnectionProvider.GitLab
};
