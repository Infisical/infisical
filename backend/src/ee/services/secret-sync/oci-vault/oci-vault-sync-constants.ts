import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const OCI_VAULT_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "OCI Vault",
  destination: SecretSync.OCIVault,
  connection: AppConnectionProvider.OCI,
  canImportSecrets: true,
  canRemoveSecretsOnDeletion: true,
  enterprise: true
};
