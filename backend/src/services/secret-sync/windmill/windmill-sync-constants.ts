import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const WINDMILL_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Windmill",
  destination: SecretSync.Windmill,
  connection: AppConnectionProvider.Windmill,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
