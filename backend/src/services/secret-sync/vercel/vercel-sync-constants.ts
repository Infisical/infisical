import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const VERCEL_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Vercel",
  destination: SecretSync.Vercel,
  connection: AppConnectionProvider.Vercel,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
