import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const QOVERY_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Qovery",
  destination: SecretSync.Qovery,
  connection: AppConnectionProvider.Qovery,
  // Qovery secrets never return their value, so importing back into Infisical is not supported.
  canImportSecrets: false,
  canRemoveSecretsOnDeletion: true
};
