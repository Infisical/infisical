import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";

export const CHEF_PKI_SYNC_LIST_OPTION = {
  name: "Chef" as const,
  connection: AppConnectionProvider.Chef,
  destination: PkiSync.Chef,
  canImportCertificates: false,
  canRemoveCertificates: true,
  canRunPostSyncCommand: false,
  canRunHealthCheckCommand: false
} as const;
