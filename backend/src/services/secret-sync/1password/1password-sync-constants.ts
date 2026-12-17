import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const ONEPASS_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "1Password",
  destination: SecretSync.OnePass,
  connection: AppConnectionProvider.OnePass,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
