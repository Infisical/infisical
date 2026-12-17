import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const NORTHFLANK_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Northflank",
  destination: SecretSync.Northflank,
  connection: AppConnectionProvider.Northflank,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
