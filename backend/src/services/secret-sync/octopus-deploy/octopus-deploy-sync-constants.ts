import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const OCTOPUS_DEPLOY_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Octopus Deploy",
  destination: SecretSync.OctopusDeploy,
  connection: AppConnectionProvider.OctopusDeploy,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
