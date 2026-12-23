import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const SNOWFLAKE_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Snowflake",
  destination: SecretSync.Snowflake,
  connection: AppConnectionProvider.Snowflake,
  canImportSecrets: false,
  canRemoveSecretsOnDeletion: true
};
