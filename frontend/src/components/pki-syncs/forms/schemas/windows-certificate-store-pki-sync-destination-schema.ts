import { z } from "zod";

import { getHostCommandVariables } from "@app/helpers/pkiSyncs";
import { HostCommandVariable, PkiSync, WindowsCertificateStoreName } from "@app/hooks/api/pkiSyncs";

import {
  BasePkiSyncSchema,
  buildWindowsCertificateNameSchema,
  HostCommandSchema,
  PkiSyncConnectionSchema,
  PkiSyncTargetHostSchema,
  PkiSyncTargetPortSchema,
  WindowsIdentitySchema
} from "./base-pki-sync-schema";

// The server refuses these in a store sync's commands, since it writes no files. Checked here too so the error shows
// on the field.
const AVAILABLE_COMMAND_VARIABLES = getHostCommandVariables(PkiSync.WindowsCertificateStore) ?? [];
const UNAVAILABLE_COMMAND_VARIABLES = Object.values(HostCommandVariable).filter(
  (variable) => !AVAILABLE_COMMAND_VARIABLES.includes(variable)
);

const StoreHostCommandSchema = HostCommandSchema.superRefine((command, ctx) => {
  const used = new Set(
    [...(command ?? "").matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map((match) => match[1])
  );
  const unavailable = UNAVAILABLE_COMMAND_VARIABLES.filter((variable) => used.has(variable));
  if (unavailable.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `This sync imports certificates into the Windows certificate store and writes no files, so ${unavailable
        .map((variable) => `{{${variable}}}`)
        .join(", ")} has no value. Only {{commonName}} and {{thumbprint}} are available.`
    });
  }
});

const IPV4_PATTERN = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HOSTNAME_PATTERN =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

const IisBindingSchema = z
  .object({
    siteName: z.string().trim().min(1, "Site is required").max(256),
    ipAddress: z
      .string()
      .trim()
      .refine((v) => v === "*" || IPV4_PATTERN.test(v), {
        message: "Use * for all addresses, or an IPv4 address"
      }),
    port: z.coerce
      .number()
      .int("Port must be a whole number")
      .min(1, "Port must be between 1 and 65535")
      .max(65535, "Port must be between 1 and 65535"),
    hostname: z
      .string()
      .trim()
      .max(253)
      .refine((v) => v === "" || HOSTNAME_PATTERN.test(v), {
        message: "Hostname must be a DNS name, such as shop.example.com"
      })
      .optional(),
    sni: z.boolean().default(false)
  })
  .refine((binding) => !binding.sni || Boolean(binding.hostname), {
    message: "SNI requires a hostname",
    path: ["hostname"]
  });

// The API's limits. The forms stop adding rows at them, because a list over its limit has no field to show the error on.
export const MAX_PRIVATE_KEY_ACCESS_ACCOUNTS = 20;
export const MAX_IIS_BINDINGS = 50;

export const EMPTY_PRIVATE_KEY_ACCESS_ROW = { identity: "" };
export const EMPTY_IIS_BINDING_ROW = {
  siteName: "",
  ipAddress: "*",
  port: 443,
  hostname: "",
  sni: false
};

const isBlank = (value: unknown) =>
  value === undefined || value === null || String(value).trim() === "";

export const isEmptyPrivateKeyAccessRow = (row: unknown) =>
  isBlank((row as { identity?: unknown } | undefined)?.identity);

export const isEmptyIisBindingRow = (row: unknown) => {
  const binding = (row ?? {}) as Record<string, unknown>;
  return (
    isBlank(binding.siteName) &&
    isBlank(binding.hostname) &&
    !binding.sni &&
    (isBlank(binding.ipAddress) ||
      String(binding.ipAddress).trim() === EMPTY_IIS_BINDING_ROW.ipAddress) &&
    (isBlank(binding.port) || Number(binding.port) === EMPTY_IIS_BINDING_ROW.port)
  );
};

// A row the user added and left empty is not input: it is neither validated nor sent. Empty rows are
// skipped in place rather than filtered out first, so every error keeps the index of the row it is on.
const listIgnoringEmptyRows = <T extends z.ZodTypeAny>(
  row: T,
  isEmptyRow: (value: unknown) => boolean,
  max: number,
  refineRows?: (rows: (z.output<T> | undefined)[], ctx: z.RefinementCtx) => void
) =>
  z
    .array(z.preprocess((value) => (isEmptyRow(value) ? undefined : value), row.optional()))
    .max(max)
    .superRefine((rows, ctx) => refineRows?.(rows as (z.output<T> | undefined)[], ctx))
    .transform((rows) => rows.filter((value): value is z.output<T> => value !== undefined));

const WindowsCertificateStoreSyncOptionsSchema = z.object({
  allowPrivateKeyExport: z.boolean().default(false),
  privateKeyAccess: listIgnoringEmptyRows(
    z.object({
      identity: WindowsIdentitySchema({
        requiredMessage: "Account is required",
        invalidMessage: "Account must be a valid Windows user or group (e.g. DOMAIN\\svc-account)"
      })
    }),
    isEmptyPrivateKeyAccessRow,
    MAX_PRIVATE_KEY_ACCESS_ACCOUNTS
  ).optional(),
  iisBindings: listIgnoringEmptyRows(
    IisBindingSchema,
    isEmptyIisBindingRow,
    MAX_IIS_BINDINGS,
    (bindings, ctx) => {
      // The same key the server uses to refuse a binding listed twice, so the error shows on the field.
      const seen = new Set<string>();
      bindings.forEach((binding, index) => {
        if (!binding) return;
        const key = `${binding.ipAddress.toLowerCase()}:${binding.port}:${(binding.hostname ?? "").toLowerCase()}`;
        if (seen.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index, "port"],
            message: "This binding is already listed"
          });
        }
        seen.add(key);
      });
    }
  ).optional(),
  healthCheckCommand: StoreHostCommandSchema,
  postSyncCommand: StoreHostCommandSchema,
  certificateNameSchema: buildWindowsCertificateNameSchema(
    "Certificate name schema must resolve to a name of 1-200 characters using only letters, digits, dots (.), dashes (-), and underscores (_). Available placeholders: {{certificateId}}, {{shortCertificateId}}, {{profileId}}, {{applicationId}}, {{applicationName}}, {{commonName}}. A schema with no placeholder can be linked to only one certificate."
  )
});

export const WindowsCertificateStorePkiSyncDestinationSchema = BasePkiSyncSchema(
  WindowsCertificateStoreSyncOptionsSchema
).merge(
  z.object({
    destination: z.literal(PkiSync.WindowsCertificateStore),
    destinationConfig: z.object({
      store: z.nativeEnum(WindowsCertificateStoreName).default(WindowsCertificateStoreName.My),
      host: PkiSyncTargetHostSchema,
      port: PkiSyncTargetPortSchema,
      sslEnabled: z.boolean().optional(),
      sslRejectUnauthorized: z.boolean().optional(),
      sslCertificate: z.string().trim().max(8192).optional()
    })
  })
);

export const UpdateWindowsCertificateStorePkiSyncDestinationSchema =
  WindowsCertificateStorePkiSyncDestinationSchema.partial().merge(
    z.object({
      name: z
        .string()
        .trim()
        .min(1, "Name is required")
        .max(255, "Name must be less than 255 characters"),
      destination: z.literal(PkiSync.WindowsCertificateStore),
      connection: PkiSyncConnectionSchema
    })
  );
