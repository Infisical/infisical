import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const TERRAFORM_CLOUD_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Terraform Cloud",
  destination: SecretSync.TerraformCloud,
  connection: AppConnectionProvider.TerraformCloud,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
