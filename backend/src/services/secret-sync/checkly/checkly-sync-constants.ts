import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const CHECKLY_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Checkly",
  destination: SecretSync.Checkly,
  connection: AppConnectionProvider.Checkly,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
