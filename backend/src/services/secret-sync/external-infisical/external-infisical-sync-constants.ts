import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const EXTERNAL_INFISICAL_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Infisical",
  destination: SecretSync.ExternalInfisical,
  connection: AppConnectionProvider.ExternalInfisical,
  canImportSecrets: true,
  canRemoveSecretsOnDeletion: true,
  supportsKeySchema: false
};
