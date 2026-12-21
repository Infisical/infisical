import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const GITHUB_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "GitHub",
  destination: SecretSync.GitHub,
  connection: AppConnectionProvider.GitHub,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
