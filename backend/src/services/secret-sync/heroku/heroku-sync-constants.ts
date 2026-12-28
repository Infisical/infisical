import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const HEROKU_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Heroku",
  destination: SecretSync.Heroku,
  connection: AppConnectionProvider.Heroku,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
