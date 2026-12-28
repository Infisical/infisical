import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export enum CloudflarePagesVariableType {
  Secret = "secret_text",
  Text = "plain_text"
}

export const CLOUDFLARE_PAGES_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Cloudflare Pages",
  destination: SecretSync.CloudflarePages,
  connection: AppConnectionProvider.Cloudflare,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
