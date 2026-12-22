import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";

import { TCircleCISyncListItem } from "./circleci-sync-types";

export const CIRCLECI_SYNC_LIST_OPTION: TCircleCISyncListItem = {
  name: "CircleCI",
  destination: SecretSync.CircleCI,
  connection: AppConnectionProvider.CircleCI,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
