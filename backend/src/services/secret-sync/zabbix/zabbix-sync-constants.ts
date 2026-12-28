import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const ZABBIX_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Zabbix",
  destination: SecretSync.Zabbix,
  connection: AppConnectionProvider.Zabbix,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};
