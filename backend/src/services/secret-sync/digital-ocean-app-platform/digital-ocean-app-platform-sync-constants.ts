import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const DIGITAL_OCEAN_APP_PLATFORM_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Digital Ocean App Platform" as const,
  destination: SecretSync.DigitalOceanAppPlatform,
  connection: AppConnectionProvider.DigitalOcean,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
