import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const CHEF_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Chef",
  destination: SecretSync.Chef,
  connection: AppConnectionProvider.Chef,
  canImportSecrets: true,
  canRemoveSecretsOnDeletion: true,
  enterprise: true
};
