import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { SecretScanningDataSource } from "../../secret-scanning-enums";
import { TBitbucketDataSourceListItem } from "./bitbucket-secret-scanning-types";

export const BITBUCKET_SECRET_SCANNING_DATA_SOURCE_LIST_OPTION: TBitbucketDataSourceListItem = {
  name: "Bitbucket",
  type: SecretScanningDataSource.Bitbucket,
  connection: AppConnectionProvider.Bitbucket
};
