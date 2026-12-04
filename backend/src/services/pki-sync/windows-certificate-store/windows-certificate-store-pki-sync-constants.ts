import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";
import { HostCommandVariable } from "@app/services/pki-sync/pki-sync-host-command-fns";
import { WINDOWS_CERTIFICATE_NAMING } from "@app/services/pki-sync/pki-sync-windows-schemas";

export enum WindowsCertificateStoreName {
  My = "My",
  WebHosting = "WebHosting"
}

export const WINDOWS_CERTIFICATE_STORE_PKI_SYNC_LIST_OPTION = {
  name: "Windows Certificate Store" as const,
  connection: AppConnection.WinRM,
  destination: PkiSync.WindowsCertificateStore,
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

// HTTP.sys and IIS's own application ID. netsh records it on every sslcert entry IIS owns.
export const IIS_APP_ID = "{4dc3e181-e14b-4a21-b022-59fc669b0914}";

// The Gateway caps a run-command script at this many characters (maxWinrmCommandChars in the CLI).
export const WINDOWS_RUN_COMMAND_MAX_CHARS = 32768;

// The Gateway's ceiling for one run-command (maxWinrmCommandTimeout in the CLI).
export const WINDOWS_STORE_COMMAND_TIMEOUT_MS = 90_000;

// A script longer than 2048 characters needs this Gateway version; earlier ones reject it.
export const WINDOWS_CERTIFICATE_STORE_MIN_GATEWAY_VERSION = "v0.43.124";

export const WINDOWS_CERTIFICATE_STORE_MAX_BINDINGS = 50;

export const WINDOWS_CERTIFICATE_STORE_MAX_KEY_ACCOUNTS = 20;

// Nothing is written to a file, so the host command variables that name files or a keystore password have no value
// here. The command schema rejects them, and messages offer only what is left.
export const WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES = [
  HostCommandVariable.CertificatePath,
  HostCommandVariable.CertificateDirectory,
  HostCommandVariable.CertificateFiles,
  HostCommandVariable.ExportPassword,
  HostCommandVariable.Pkcs12Password
];
