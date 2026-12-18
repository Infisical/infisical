import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const TEAMCITY_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "TeamCity",
  destination: SecretSync.TeamCity,
  connection: AppConnectionProvider.TeamCity,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
