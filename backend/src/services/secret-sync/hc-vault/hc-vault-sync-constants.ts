import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const HC_VAULT_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Hashicorp Vault",
  destination: SecretSync.HCVault,
  connection: AppConnectionProvider.HCVault,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
