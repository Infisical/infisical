import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const OVH_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "OVHcloud",
  destination: SecretSync.OVH,
  connection: AppConnectionProvider.OVH,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
