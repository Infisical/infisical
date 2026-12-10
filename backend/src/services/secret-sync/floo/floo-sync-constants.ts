import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const FLOO_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Floo",
  destination: SecretSync.Floo,
  connection: AppConnection.Floo,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
