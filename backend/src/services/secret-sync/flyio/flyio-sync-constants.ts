import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const FLYIO_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Fly.io",
  destination: SecretSync.Flyio,
  connection: AppConnectionProvider.Flyio,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
