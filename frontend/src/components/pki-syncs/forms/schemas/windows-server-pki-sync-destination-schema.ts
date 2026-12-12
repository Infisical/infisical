import { z } from "zod";

import {
  PemCertificateExtension,
  PkiSync,
  PkiSyncExportFormat,
  WindowsFileAccess
} from "@app/hooks/api/pkiSyncs";

import {
  BasePkiSyncSchema,
  buildWindowsCertificateNameSchema,
  HostCommandSchema,
  PkiSyncConnectionSchema,
  PkiSyncTargetHostSchema,
  PkiSyncTargetPortSchema,
  WindowsIdentitySchema
} from "./base-pki-sync-schema";

const WindowsServerSyncOptionsSchema = z.object({
  exportFormat: z.nativeEnum(PkiSyncExportFormat).default(PkiSyncExportFormat.Pkcs12),
  pemCertificateExtension: z
    .nativeEnum(PemCertificateExtension)
    .default(PemCertificateExtension.Pem),
  combineCertificateChain: z.boolean().default(false),
  keystoreAlias: z.string().optional(),
  includeTruststore: z.boolean().optional(),
  fileAccessRules: z
    .array(
      z.object({
        identity: WindowsIdentitySchema({
          requiredMessage: "Identity is required",
          invalidMessage:
            "Identity must be a valid Windows user or group (e.g. DOMAIN\\svc-account)"
        }),
        access: z.nativeEnum(WindowsFileAccess)
      })
    )
    .max(20)
    .optional(),
  includePrivateKey: z.boolean().default(true),
  healthCheckCommand: HostCommandSchema,
  postSyncCommand: HostCommandSchema,
  certificateNameSchema: buildWindowsCertificateNameSchema(
    "Certificate name schema must resolve to a single file name of 1-200 characters using only letters, digits, dots (.), dashes (-), and underscores (_). Available placeholders: {{certificateId}}, {{shortCertificateId}}, {{profileId}}, {{applicationId}}, {{applicationName}}, {{commonName}}. A schema with no placeholder can be linked to only one certificate."
  )
});

const WindowsDestinationPathSchema = z
  .string()
  .trim()
  .min(1, "Destination path is required")
  .max(4096, "Destination path is too long")
  .refine((p) => /^[a-zA-Z]:\\/.test(p), {
    message: "Destination path must be an absolute Windows drive path (for example C:\\certs)"
  })
  .refine((p) => !/(^|[\\/])\.\.([\\/]|$)/.test(p), {
    message: "Destination path must not contain '..'"
  })
  .refine((p) => !/[\\/]{2,}/.test(p), {
    message: "Destination path must not contain consecutive path separators"
  });

export const WindowsServerPkiSyncDestinationSchema = BasePkiSyncSchema(
  WindowsServerSyncOptionsSchema
).merge(
  z.object({
    destination: z.literal(PkiSync.WindowsServer),
    destinationConfig: z.object({
      destinationPath: WindowsDestinationPathSchema,
      host: PkiSyncTargetHostSchema,
      port: PkiSyncTargetPortSchema,
      sslEnabled: z.boolean().optional(),
      sslRejectUnauthorized: z.boolean().optional(),
      sslCertificate: z.string().trim().max(8192).optional()
    }),
    credentials: z
      .object({
        exportPassword: z.string().optional()
      })
      .optional()
  })
);

export const UpdateWindowsServerPkiSyncDestinationSchema =
  WindowsServerPkiSyncDestinationSchema.partial().merge(
    z.object({
      name: z
        .string()
        .trim()
        .min(1, "Name is required")
        .max(255, "Name must be less than 255 characters"),
      destination: z.literal(PkiSync.WindowsServer),
      connection: PkiSyncConnectionSchema
    })
  );
