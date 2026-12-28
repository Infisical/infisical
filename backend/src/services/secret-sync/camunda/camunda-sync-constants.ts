import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const CAMUNDA_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Camunda",
  destination: SecretSync.Camunda,
  connection: AppConnectionProvider.Camunda,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
