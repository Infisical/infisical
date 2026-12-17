import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const DEVIN_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Devin",
  destination: SecretSync.Devin,
  connection: AppConnectionProvider.Devin,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
