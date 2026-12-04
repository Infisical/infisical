import { z } from "zod";

import { getHostCommandVariables } from "@app/helpers/pkiSyncs";
import { HostCommandVariable, PkiSync, WindowsCertificateStoreName } from "@app/hooks/api/pkiSyncs";

import {
  BasePkiSyncSchema,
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
        .join(", ")} has no value. Only {{commonName}} is available.`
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
    message: "A binding with SNI on needs a hostname",
    path: ["hostname"]
  });

// The API's limits. The forms stop adding rows at them, because a list over its limit has no field to show the error on.
export const MAX_PRIVATE_KEY_ACCESS_ACCOUNTS = 20;
export const MAX_IIS_BINDINGS = 50;

const WindowsCertificateStoreSyncOptionsSchema = z.object({
  allowPrivateKeyExport: z.boolean().default(false),
  privateKeyAccess: z
    .array(
      z.object({
        identity: WindowsIdentitySchema({
          requiredMessage: "Account is required",
          invalidMessage: "Account must be a valid Windows user or group (e.g. DOMAIN\\svc-account)"
        })
      })
    )
    .max(MAX_PRIVATE_KEY_ACCESS_ACCOUNTS)
    .optional(),
  iisBindings: z
    .array(IisBindingSchema)
    .max(MAX_IIS_BINDINGS)
    .optional()
    .superRefine((bindings, ctx) => {
      // The same key the server uses to refuse a binding listed twice, so the error shows on the field.
      const seen = new Set<string>();
      bindings?.forEach((binding, index) => {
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
    }),
  healthCheckCommand: StoreHostCommandSchema,
  postSyncCommand: StoreHostCommandSchema,
  certificateNameSchema: z.string().optional()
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
