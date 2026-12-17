import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const CLOUD66_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Cloud 66",
  destination: SecretSync.Cloud66,
  connection: AppConnectionProvider.Cloud66,
  canImportSecrets: true,
  canRemoveSecretsOnDeletion: true
};
