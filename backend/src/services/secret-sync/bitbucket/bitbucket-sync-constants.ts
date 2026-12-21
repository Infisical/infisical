import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const BITBUCKET_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Bitbucket",
  destination: SecretSync.Bitbucket,
  connection: AppConnectionProvider.Bitbucket,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
