import RE2 from "re2";
import { z } from "zod";

import { PKCS12_ASCII_REQUIREMENT } from "@app/lib/validator/password-policy";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { pkiDescriptionSchema } from "@app/services/certificate-common/certificate-constants";
import { buildCertificateNameSchemaTestName } from "@app/services/pki-sync/pki-sync-certificate-name-fns";
import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";
import {
  EXPORT_PASSWORD_BLANK_MESSAGE,
  isBlankExportPassword,
  isKeystoreExportFormat,
  isNonAsciiPkcs12Password,
  KEYSTORE_PASSWORD_REQUIRED_MESSAGE,
  PemCertificateExtension,
  PkiSyncExportFormat
} from "@app/services/pki-sync/pki-sync-export-fns";
import {
  BaseHealthCheckTestSchema,
  ExportPasswordSchema,
  HostCommandSchema,
  IncludeTruststoreSchema,
  KeystoreAliasSchema,
  PkiSyncFiltersField,
  PkiSyncSchema,
  PkiSyncTargetHostSchema,
  PkiSyncTargetPortSchema,
  UpdatePkiSyncFiltersField
} from "@app/services/pki-sync/pki-sync-schemas";

import { WINDOWS_SERVER_NAMING } from "./windows-server-pki-sync-constants";

// Accepts only a local drive-letter path (C:\...). UNC paths (\\server\share) are rejected: a
// UNC destination would make the target host authenticate to, and write private key material to, an
// arbitrary SMB server, so remote shares must go through a separately authorized connection instead.
const WINDOWS_ABSOLUTE_PATH = new RE2("^[a-zA-Z]:\\\\");
// Rejects a ".." path segment. Windows treats both "\" and "/" as separators, so both must be
// checked or "C:\certs/../.." would slip past a backslash-only test.
const WINDOWS_PATH_TRAVERSAL = new RE2("(^|[\\\\/])\\.\\.([\\\\/]|$)");
// The path is embedded in a PowerShell single-quoted literal on the gateway. Restricting it to a
// conservative Windows-path character set keeps out shell metacharacters and the Unicode quote
// code points PowerShell also treats as string delimiters, so it cannot break out of the literal.
const WINDOWS_PATH_ALLOWED_CHARS = new RE2("^[A-Za-z0-9 ._\\-\\\\/:]+$");
// Runs of 2+ separators (e.g. C:\\certs). Windows can normalize these to a different location, so a
// delivery would silently land elsewhere.
const WINDOWS_DOUBLE_SEPARATOR = new RE2("[\\\\/]{2,}");
// A Windows account name (user or group), e.g. "DOMAIN\\svc", "user@domain.com", "BUILTIN\\Administrators",
// "NT AUTHORITY\\SYSTEM", ".\\localuser". Restricted so it is safe to embed in the icacls command on the host.
const WINDOWS_IDENTITY = new RE2("^[A-Za-z0-9 ._@$\\\\-]+$");

// Access level granted on delivered files; mapped to icacls rights on the gateway (R / M / F).
export enum WindowsFileAccess {
  Read = "read",
  Modify = "modify",
  FullControl = "full-control"
}

export const WindowsServerPkiSyncConfigSchema = z.object({
  destinationPath: z
    .string()
    .trim()
    .min(1, "Destination path is required")
    .max(4096, "Destination path is too long")
    .refine((p) => WINDOWS_ABSOLUTE_PATH.test(p), {
      message: "Destination path must be an absolute Windows drive path (for example C:\\certs)"
    })
    .refine((p) => WINDOWS_PATH_ALLOWED_CHARS.test(p), {
      message: "Destination path may only contain letters, digits, spaces, and the characters . _ - \\ / :"
    })
    .refine((p) => !WINDOWS_PATH_TRAVERSAL.test(p), { message: "Destination path must not contain '..'" })
    .refine((p) => !WINDOWS_DOUBLE_SEPARATOR.test(p), {
      message: "Destination path must not contain consecutive path separators"
    }),
  host: PkiSyncTargetHostSchema,
  port: PkiSyncTargetPortSchema,
  sslEnabled: z
    .boolean()
    .optional()
    .describe("Reach the host over HTTPS WinRM instead of HTTP with NTLM message encryption."),
  sslRejectUnauthorized: z.boolean().optional().describe("Verify the host's WinRM certificate when using HTTPS."),
  sslCertificate: z
    .string()
    .trim()
    .max(8192)
    .optional()
    .describe("CA certificate (PEM) used to verify a self-signed WinRM HTTPS listener (HTTPS only).")
});

export const WindowsServerPkiSyncOptionsSchema = z.object({
  canRemoveCertificates: z.boolean().default(false),
  includeRootCa: z.boolean().default(false),
  includePrivateKey: z.boolean().default(true),
  exportFormat: z.nativeEnum(PkiSyncExportFormat).default(PkiSyncExportFormat.Pkcs12),
  pemCertificateExtension: z.nativeEnum(PemCertificateExtension).default(PemCertificateExtension.Pem),
  combineCertificateChain: z.boolean().default(false),
  keystoreAlias: KeystoreAliasSchema,
  includeTruststore: IncludeTruststoreSchema,
  fileAccessRules: z
    .array(
      z.object({
        identity: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .refine((v) => WINDOWS_IDENTITY.test(v), {
            message: "Identity must be a valid Windows user or group (for example DOMAIN\\svc-account)"
          }),
        access: z.nativeEnum(WindowsFileAccess)
      })
    )
    .max(20)
    .optional(),
  healthCheckCommand: HostCommandSchema,
  postSyncCommand: HostCommandSchema,
  certificateNameSchema: z
    .string()
    .trim()
    .min(1, "Certificate name schema is required")
    .refine(
      (schema) => {
        const testName = buildCertificateNameSchemaTestName(schema);
        const hasForbiddenChars = WINDOWS_SERVER_NAMING.FORBIDDEN_CHARACTERS.split("").some((char) =>
          testName.includes(char)
        );
        return WINDOWS_SERVER_NAMING.NAME_PATTERN.test(testName) && !hasForbiddenChars;
      },
      {
        message:
          "Certificate name schema must resolve to a single file name of 1-200 characters using only letters, digits, dots (.), dashes (-), and underscores (_). Available placeholders: {{certificateId}}, {{shortCertificateId}}, {{profileId}}, {{applicationId}}, {{applicationName}}, {{commonName}}. A schema with no placeholder can be linked to only one certificate."
      }
    )
});

// Sync-level secrets (the PKCS#12 / JKS export password) accepted on create/update. Stored encrypted in
// pki_syncs.encryptedCredentials and never returned.
export const WindowsServerPkiSyncCredentialsSchema = z.object({
  exportPassword: ExportPasswordSchema.optional()
});

export const WindowsServerPkiSyncSchema = PkiSyncSchema.extend({
  destination: z.literal(PkiSync.WindowsServer),
  destinationConfig: WindowsServerPkiSyncConfigSchema,
  syncOptions: WindowsServerPkiSyncOptionsSchema
});

export const CreateWindowsServerPkiSyncSchema = z
  .object({
    name: z.string().trim().min(1).max(256),
    description: pkiDescriptionSchema.optional(),
    isAutoSyncEnabled: z.boolean().default(true),
    destinationConfig: WindowsServerPkiSyncConfigSchema,
    syncOptions: WindowsServerPkiSyncOptionsSchema,
    credentials: WindowsServerPkiSyncCredentialsSchema.optional(),
    subscriberId: z.string().nullish(),
    connectionId: z.string(),
    applicationId: z.string().uuid().optional(),
    certificateIds: z.array(z.string().uuid()).optional(),
    filters: PkiSyncFiltersField
  })
  .superRefine((data, ctx) => {
    if (!isKeystoreExportFormat(data.syncOptions.exportFormat)) return;
    if (!data.credentials?.exportPassword) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["credentials", "exportPassword"],
        message: KEYSTORE_PASSWORD_REQUIRED_MESSAGE
      });
    } else if (isBlankExportPassword(data.credentials.exportPassword)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["credentials", "exportPassword"],
        message: EXPORT_PASSWORD_BLANK_MESSAGE
      });
    } else if (isNonAsciiPkcs12Password(data.syncOptions.exportFormat, data.credentials.exportPassword)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["credentials", "exportPassword"],
        message: PKCS12_ASCII_REQUIREMENT.validationMessage
      });
    }
  });

export const UpdateWindowsServerPkiSyncSchema = z.object({
  name: z.string().trim().min(1).max(256).optional(),
  description: pkiDescriptionSchema.optional(),
  isAutoSyncEnabled: z.boolean().optional(),
  destinationConfig: WindowsServerPkiSyncConfigSchema.optional(),
  syncOptions: WindowsServerPkiSyncOptionsSchema.optional(),
  credentials: WindowsServerPkiSyncCredentialsSchema.optional(),
  subscriberId: z.string().nullish(),
  connectionId: z.string().optional(),
  filters: UpdatePkiSyncFiltersField
});

export const WindowsServerPkiSyncListItemSchema = z.object({
  name: z.literal("Windows Server"),
  connection: z.literal(AppConnection.WinRM),
  additionalConnections: z.literal(AppConnection.LDAP).array().optional(),
  destination: z.literal(PkiSync.WindowsServer),
  canImportCertificates: z.literal(false),
  canRemoveCertificates: z.literal(true)
});

export const WindowsServerPkiSyncHealthCheckTestSchema = BaseHealthCheckTestSchema.extend({
  destinationConfig: WindowsServerPkiSyncConfigSchema,
  syncOptions: WindowsServerPkiSyncOptionsSchema.partial()
});
