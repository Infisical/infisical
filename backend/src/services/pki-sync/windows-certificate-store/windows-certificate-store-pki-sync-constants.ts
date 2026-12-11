import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";
import { HostCommandVariable } from "@app/services/pki-sync/pki-sync-host-command-fns";
import { WINDOWS_CERTIFICATE_NAMING } from "@app/services/pki-sync/pki-sync-windows-schemas";

export enum WindowsCertificateStoreName {
  My = "My",
  WebHosting = "WebHosting"
}

export const WINDOWS_CERTIFICATE_STORE_PKI_SYNC_LIST_OPTION = {
  name: "Windows Server Certificate Store" as const,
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

// HTTP.sys and IIS's own application ID. HTTP.sys records it on every SSL certificate entry IIS sets.
export const IIS_APP_ID = "{4dc3e181-e14b-4a21-b022-59fc669b0914}";

// The Gateway caps a run-command script at this many characters (maxWinrmCommandChars in the CLI).
export const WINDOWS_RUN_COMMAND_MAX_CHARS = 32768;

// The run-command timeout the backend asks the Gateway for, and the length the install's time budget is held to. The
// Gateway doesn't stop a command at this time. Its own deadline for an operation, 120 s (see WINRM_RPC_TIMEOUT_MS), is
// the limit, so the budget keeps 30 s in hand.
export const WINDOWS_STORE_COMMAND_TIMEOUT_MS = 90_000;

// Seconds into the install script, less the put-back allowances below for every binding switched so far, after which
// it stops switching and checking bindings and puts them back. The rest of WINDOWS_STORE_COMMAND_TIMEOUT_MS covers the
// command's start (up to 7 s measured), the step under way (a check takes up to 6.5 s) and the report. Counted from
// the start of the script, not of the check.
export const WINDOWS_STORE_SWITCH_DEADLINE_SECONDS = 60;

// Time the put-back allows for each HTTP.sys entry it restores, and for each IIS binding the run created and removes.
// On Windows Server 2025 with two vCPUs, an update through the HTTP Server API and the read that checks it took up to
// 0.1 s, and Remove-WebBinding, with one vCPU busy, 1.38 s. Fifty entries then take 12.5 s of the deadline above.
export const WINDOWS_STORE_PUT_BACK_ENTRY_SECONDS = 0.25;
export const WINDOWS_STORE_PUT_BACK_BINDING_SECONDS = 2;

// The most the sealed .pfx and the intermediate CA certificates may take in the install script. The settings check
// leaves exactly this much room and a run refuses a certificate that takes more, so settings the check accepts fit
// with every certificate a run sends. A 4096-bit RSA certificate with ten names and two 4096-bit intermediates, with
// the extensions public and AD CS CAs add, take about 12,400 characters.
export const WINDOWS_STORE_RESERVED_CERTIFICATE_CHARS = 12_500;

// Windows Server 2016. Older servers are refused before anything on them changes.
export const WINDOWS_STORE_MIN_BUILD = 14393;

// Windows Server 2019, the first server that imports a .pfx whose key is encrypted with AES. Older ones get it
// encrypted with 3DES.
export const WINDOWS_STORE_AES_PFX_MIN_BUILD = 17763;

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
