import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const ONA_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Ona",
  destination: SecretSync.Ona,
  connection: AppConnectionProvider.Ona,
  canImportSecrets: false,
  canRemoveSecretsOnDeletion: true
};
