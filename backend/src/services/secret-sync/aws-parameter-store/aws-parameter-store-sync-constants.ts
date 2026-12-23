import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const AWS_PARAMETER_STORE_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "AWS Parameter Store",
  destination: SecretSync.AWSParameterStore,
  connection: AppConnectionProvider.AWS,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true,
  supportsPreserveFolderStructure: true
};
