import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";

export const NUTANIX_PRISM_CENTRAL_PKI_SYNC_LIST_OPTION = {
  name: "Nutanix Prism Central" as const,
  connection: AppConnectionProvider.NutanixPrismCentral,
  destination: PkiSync.NutanixPrismCentral,
  canImportCertificates: false,
  canRemoveCertificates: false,
  canRunPostSyncCommand: false,
  canRunHealthCheckCommand: false,
  maxCertificates: 1
} as const;
