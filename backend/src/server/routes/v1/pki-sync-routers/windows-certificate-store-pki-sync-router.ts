import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";
import {
  CreateWindowsCertificateStorePkiSyncSchema,
  UpdateWindowsCertificateStorePkiSyncSchema,
  WINDOWS_CERTIFICATE_STORE_PKI_SYNC_LIST_OPTION,
  WindowsCertificateStorePkiSyncHealthCheckTestSchema,
  WindowsCertificateStorePkiSyncSchema
} from "@app/services/pki-sync/windows-certificate-store";

import { registerSyncPkiEndpoints } from "./pki-sync-endpoints";

export const registerWindowsCertificateStorePkiSyncRouter = async (
  server: FastifyZodProvider,
  enableOperationId: boolean = true
) =>
  registerSyncPkiEndpoints({
    destination: PkiSync.WindowsCertificateStore,
    server,
    responseSchema: WindowsCertificateStorePkiSyncSchema,
    createSchema: CreateWindowsCertificateStorePkiSyncSchema,
    updateSchema: UpdateWindowsCertificateStorePkiSyncSchema,
    healthCheckTestSchema: WindowsCertificateStorePkiSyncHealthCheckTestSchema,
    syncOptions: {
      canImportCertificates: WINDOWS_CERTIFICATE_STORE_PKI_SYNC_LIST_OPTION.canImportCertificates,
      canRemoveCertificates: WINDOWS_CERTIFICATE_STORE_PKI_SYNC_LIST_OPTION.canRemoveCertificates,
      canRunHealthCheckCommand: WINDOWS_CERTIFICATE_STORE_PKI_SYNC_LIST_OPTION.canRunHealthCheckCommand
    },
    enableOperationId
  });
