import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const DATABRICKS_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Databricks",
  destination: SecretSync.Databricks,
  connection: AppConnectionProvider.Databricks,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
