import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export enum CloudflareSecretsStoreScope {
  Workers = "workers",
  AiGateway = "ai_gateway",
  Containers = "containers"
}

export const CLOUDFLARE_SECRETS_STORE_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Cloudflare Secrets Store",
  destination: SecretSync.CloudflareSecretsStore,
  connection: AppConnectionProvider.Cloudflare,
  canImportSecrets: false,
  canRemoveSecretsOnDeletion: true
};
