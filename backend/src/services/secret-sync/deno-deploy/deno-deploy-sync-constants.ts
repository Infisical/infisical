import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const DENO_DEPLOY_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Deno Deploy",
  destination: SecretSync.DenoDeploy,
  connection: AppConnectionProvider.DenoDeploy,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
