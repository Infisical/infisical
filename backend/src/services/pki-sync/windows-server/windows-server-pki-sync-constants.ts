import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";
import { PkiSyncExportFormat } from "@app/services/pki-sync/pki-sync-export-fns";
import { WINDOWS_CERTIFICATE_NAMING } from "@app/services/pki-sync/pki-sync-windows-schemas";

export const WINDOWS_SERVER_DEFAULT_EXPORT_FORMAT = PkiSyncExportFormat.Pkcs12;

export const WINDOWS_SERVER_PKI_SYNC_LIST_OPTION = {
  name: "Windows Server" as const,
  connection: AppConnectionProvider.WinRM,
  destination: PkiSync.WindowsServer,
  canImportCertificates: false,
  canRemoveCertificates: true,
  canRunPostSyncCommand: true,
  canRunHealthCheckCommand: true,
  defaultCertificateNameSchema: "{{commonName}}",
  forbiddenCharacters: WINDOWS_CERTIFICATE_NAMING.FORBIDDEN_CHARACTERS,
  allowedCharacterPattern: WINDOWS_CERTIFICATE_NAMING.ALLOWED_CHARACTER_PATTERN,
  maxCertificateNameLength: WINDOWS_CERTIFICATE_NAMING.MAX_NAME_LENGTH,
  minCertificateNameLength: WINDOWS_CERTIFICATE_NAMING.MIN_NAME_LENGTH
} as const;
