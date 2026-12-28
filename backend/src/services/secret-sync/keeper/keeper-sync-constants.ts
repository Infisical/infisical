import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const KEEPER_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Keeper Password Manager",
  destination: SecretSync.Keeper,
  connection: AppConnectionProvider.Keeper,
  canImportSecrets: true,
  canRemoveSecretsOnDeletion: true
};
