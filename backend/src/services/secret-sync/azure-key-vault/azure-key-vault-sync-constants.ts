import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const AZURE_KEY_VAULT_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Azure Key Vault",
  destination: SecretSync.AzureKeyVault,
  connection: AppConnectionProvider.AzureKeyVault,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
