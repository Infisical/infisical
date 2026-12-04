import { isIP } from "node:net";

import RE2 from "re2";
import { z } from "zod";

import { HOSTNAME_MAX_LENGTH, isValidHostname } from "@app/lib/validator/validate-hostname";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { pkiDescriptionSchema } from "@app/services/certificate-common/certificate-constants";
import { buildCertificateNameSchemaTestName } from "@app/services/pki-sync/pki-sync-certificate-name-fns";
import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";
import {
  commandUsesHostCommandVariable,
  formatHostCommandVariables
} from "@app/services/pki-sync/pki-sync-host-command-fns";
import {
  BaseHealthCheckTestSchema,
  HostCommandSchema,
  PkiSyncFiltersField,
  PkiSyncSchema,
  PkiSyncTargetHostSchema,
  PkiSyncTargetPortSchema,
  UpdatePkiSyncFiltersField
} from "@app/services/pki-sync/pki-sync-schemas";
import { WINDOWS_SERVER_NAMING } from "@app/services/pki-sync/windows-server/windows-server-pki-sync-constants";
import { WINDOWS_IDENTITY } from "@app/services/pki-sync/windows-server/windows-server-pki-sync-schemas";

import {
  WINDOWS_CERTIFICATE_STORE_MAX_BINDINGS,
  WINDOWS_CERTIFICATE_STORE_MAX_KEY_ACCOUNTS,
  WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES,
  WindowsCertificateStoreName
} from "./windows-certificate-store-pki-sync-constants";

// IIS site names are free text. They reach PowerShell as single-quoted literals, so only control
// characters need keeping out.
const IIS_SITE_NAME = new RE2("^[^\\x00-\\x1f\\x7f]+$");

const StoreHostCommandSchema = HostCommandSchema.superRefine((command, ctx) => {
  const used = WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES.filter((variable) =>
    commandUsesHostCommandVariable(command ?? undefined, variable)
  );
  if (used.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `This sync imports certificates into the Windows certificate store and writes no files, so ${formatHostCommandVariables(
        used
      )} has no value. Only {{commonName}} is available.`
    });
  }
});

export const WindowsIisBindingSchema = z
  .object({
    siteName: z
      .string()
      .trim()
      .min(1, "Site name is required")
      .max(256)
      .refine((v) => IIS_SITE_NAME.test(v), { message: "Site name cannot contain control characters" })
      .describe("The IIS site that owns the binding, as shown in IIS Manager (for example Default Web Site)."),
    ipAddress: z
      .string()
      .trim()
      .default("*")
      .refine((v) => v === "*" || isIP(v) === 4, {
        message: "IP address must be * (all unassigned) or an IPv4 address"
      })
      .describe(
        "The binding's IP address. * is IIS Manager's All Unassigned: every address on the server that no other binding on this port uses. Defaults to *."
      ),
    port: z.coerce.number().int().min(1).max(65535).default(443).describe("The binding's HTTPS port. Defaults to 443."),
    hostname: z
      .string()
      .trim()
      .max(HOSTNAME_MAX_LENGTH)
      .refine((v) => v === "" || isValidHostname(v), {
        message: "Hostname must be a DNS name (for example shop.example.com)"
      })
      .optional()
      .describe("The binding's host name. Required when SNI is on; leave empty for a binding that answers every name."),
    sni: z
      .boolean()
      .default(false)
      .describe("Require Server Name Indication, so the binding serves this certificate only for its host name.")
  })
  .refine((binding) => !binding.sni || Boolean(binding.hostname), {
    message: "A binding with SNI on needs a hostname",
    path: ["hostname"]
  });

const bindingKey = (binding: z.infer<typeof WindowsIisBindingSchema>) =>
  `${binding.sni ? "SNI " : ""}${binding.ipAddress.toLowerCase()}:${binding.port}:${(binding.hostname ?? "").toLowerCase()}`;

export const WindowsCertificateStorePkiSyncConfigSchema = z.object({
  store: z
    .nativeEnum(WindowsCertificateStoreName)
    .default(WindowsCertificateStoreName.My)
    .describe(
      "The Local Machine store to import into. My is the Personal store most services read from; WebHosting is the store IIS provides for site certificates. Defaults to My."
    ),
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

export const WindowsCertificateStorePkiSyncOptionsSchema = z.object({
  canRemoveCertificates: z
    .boolean()
    .default(false)
    .describe(
      "Delete a certificate from the store once it is revoked, expired or unlinked from this sync. A certificate an HTTPS binding still uses is deleted once no binding uses it. A certificate replaced by its renewal is deleted whether or not this is on."
    ),
  allowPrivateKeyExport: z
    .boolean()
    .default(false)
    .describe(
      "Mark the imported private key exportable. Off by default, so the key can't be exported from the store. A change applies to certificates installed after it, not to a copy already in the store."
    ),
  privateKeyAccess: z
    .array(
      z.object({
        identity: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .refine((v) => WINDOWS_IDENTITY.test(v), {
            message: "Account must be a valid Windows user or group (for example DOMAIN\\svc-account)"
          })
      })
    )
    .max(WINDOWS_CERTIFICATE_STORE_MAX_KEY_ACCOUNTS)
    .optional()
    .describe(
      "Accounts given Read access to the private key on every sync, for services that run as an account other than the one IIS uses. An account removed from this list loses that access on the next sync, on the certificates the sync still installs."
    ),
  iisBindings: z
    .array(WindowsIisBindingSchema)
    .max(WINDOWS_CERTIFICATE_STORE_MAX_BINDINGS)
    .optional()
    .superRefine((bindings, ctx) => {
      const seen = new Set<string>();
      bindings?.forEach((binding, index) => {
        const key = bindingKey(binding);
        if (seen.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index],
            message: `Binding ${key} is listed twice`
          });
        }
        seen.add(key);
      });
    })
    .describe(
      "IIS HTTPS bindings to serve the certificate on. A sync with bindings holds exactly one certificate. A binding removed from this list is released on the next sync: its SSL certificate is cleared, and the binding is removed from the site if this sync added it. A binding is left as it is when it now has a certificate this sync doesn't manage, or shares its IP address and port, without SNI, with a binding still listed. Leave empty to import into the store without listing bindings; on renewal, IIS bindings that served the old certificate still switch."
    ),
  healthCheckCommand: StoreHostCommandSchema,
  postSyncCommand: StoreHostCommandSchema,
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
          "Certificate name schema must resolve to a name of 1-200 characters using only letters, digits, dots (.), dashes (-), and underscores (_). Available placeholders: {{certificateId}}, {{shortCertificateId}}, {{profileId}}, {{applicationId}}, {{applicationName}}, {{commonName}}. A schema with no placeholder can be linked to only one certificate."
      }
    )
    .describe("The friendly name given to each certificate in the store.")
});

export const WindowsCertificateStorePkiSyncSchema = PkiSyncSchema.extend({
  destination: z.literal(PkiSync.WindowsCertificateStore),
  destinationConfig: WindowsCertificateStorePkiSyncConfigSchema,
  syncOptions: WindowsCertificateStorePkiSyncOptionsSchema
});

const SubscriberIdSchema = z.string().uuid().nullish();
const ConnectionIdSchema = z.string().uuid();

export const CreateWindowsCertificateStorePkiSyncSchema = z.object({
  name: z.string().trim().min(1).max(256),
  description: pkiDescriptionSchema.optional(),
  isAutoSyncEnabled: z.boolean().default(true),
  destinationConfig: WindowsCertificateStorePkiSyncConfigSchema,
  syncOptions: WindowsCertificateStorePkiSyncOptionsSchema,
  subscriberId: SubscriberIdSchema,
  connectionId: ConnectionIdSchema,
  applicationId: z.string().uuid().optional(),
  certificateIds: z.array(z.string().uuid()).max(100).optional(),
  filters: PkiSyncFiltersField
});

export const UpdateWindowsCertificateStorePkiSyncSchema = z.object({
  name: z.string().trim().min(1).max(256).optional(),
  description: pkiDescriptionSchema.optional(),
  isAutoSyncEnabled: z.boolean().optional(),
  destinationConfig: WindowsCertificateStorePkiSyncConfigSchema.optional(),
  syncOptions: WindowsCertificateStorePkiSyncOptionsSchema.optional(),
  subscriberId: SubscriberIdSchema,
  connectionId: ConnectionIdSchema.optional(),
  filters: UpdatePkiSyncFiltersField
});

export const WindowsCertificateStorePkiSyncListItemSchema = z.object({
  name: z.literal("Windows Certificate Store"),
  connection: z.literal(AppConnection.WinRM),
  additionalConnections: z.literal(AppConnection.LDAP).array().optional(),
  destination: z.literal(PkiSync.WindowsCertificateStore),
  canImportCertificates: z.literal(false),
  canRemoveCertificates: z.literal(true)
});

export const WindowsCertificateStorePkiSyncHealthCheckTestSchema = BaseHealthCheckTestSchema.extend({
  destinationConfig: WindowsCertificateStorePkiSyncConfigSchema,
  syncOptions: WindowsCertificateStorePkiSyncOptionsSchema.partial()
});

// What the sync has put on the server, kept on the sync (pki_syncs.destinationState) rather than on certificate
// rows, which renewal replaces and unlinking deletes. Never returned by the API.
export const WindowsCertificateStoreDestinationStateSchema = z.object({
  installed: z
    .object({
      thumbprint: z.string(),
      store: z.string(),
      certificateId: z.string().optional(),
      // Removed from the sync while a binding still used it or Windows refused the delete: the next sync deletes it.
      removalRequested: z.boolean().optional()
    })
    .array()
    .default([]),
  bindings: z
    .object({
      siteName: z.string(),
      ipAddress: z.string(),
      port: z.number(),
      hostname: z.string().default(""),
      sni: z.boolean(),
      created: z.boolean().default(false)
    })
    .array()
    .default([]),
  // Accounts the last sync gave Read on the private key, so one taken out of the settings can lose it.
  keyAccess: z.string().array().default([])
});
