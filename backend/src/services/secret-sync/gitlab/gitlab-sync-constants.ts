import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const GITLAB_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "GitLab",
  destination: SecretSync.GitLab,
  connection: AppConnectionProvider.GitLab,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
