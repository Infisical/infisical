import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const AWS_SECRETS_MANAGER_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "AWS Secrets Manager",
  destination: SecretSync.AWSSecretsManager,
  connection: AppConnectionProvider.AWS,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true,
  supportsPreserveFolderStructure: true
};
