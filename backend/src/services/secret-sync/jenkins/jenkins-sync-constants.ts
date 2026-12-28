import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const JENKINS_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Jenkins",
  destination: SecretSync.Jenkins,
  connection: AppConnectionProvider.Jenkins,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
