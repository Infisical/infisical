import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const SUPABASE_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Supabase",
  destination: SecretSync.Supabase,
  connection: AppConnectionProvider.Supabase,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: false
};
