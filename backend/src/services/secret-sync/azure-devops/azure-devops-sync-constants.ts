import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const AZURE_DEVOPS_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Azure DevOps",
  destination: SecretSync.AzureDevOps,
  connection: AppConnectionProvider.AzureDevOps,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
