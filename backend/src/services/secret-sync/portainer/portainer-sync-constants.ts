import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const PORTAINER_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Portainer",
  destination: SecretSync.Portainer,
  connection: AppConnectionProvider.Portainer,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
