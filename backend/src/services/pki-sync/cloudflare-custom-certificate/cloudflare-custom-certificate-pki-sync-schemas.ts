import { z } from "zod";

import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { CLOUDFLARE_CUSTOM_CERTIFICATE_PKI_SYNC_OPTIONS } from "@app/lib/api-docs";
import { openApiHidden } from "@app/server/lib/schemas";
import { pkiDescriptionSchema } from "@app/services/certificate-common/certificate-constants";
import { buildCertificateNameSchemaTestName } from "@app/services/pki-sync/pki-sync-certificate-name-fns";
import { PkiSync } from "@app/services/pki-sync/pki-sync-enums";
import {
  HostCommandSchema,
  PkiSyncCertificateIdsSchema,
  PkiSyncFiltersField,
  PkiSyncSchema,
  UpdatePkiSyncFiltersField
} from "@app/services/pki-sync/pki-sync-schemas";

import {
  CLOUDFLARE_CUSTOM_CERTIFICATE_NAMING,
  CloudflareBundleMethod
} from "./cloudflare-custom-certificate-pki-sync-constants";

export const CloudflareCustomCertificatePkiSyncConfigSchema = z.object({
  zoneId: z.string().min(1, "Zone ID is required")
});

// API-facing schema - only exposes user-configurable options
export const CloudflareCustomCertificatePkiSyncOptionsSchema = z.object({
  canRemoveCertificates: z.boolean().default(true),
  healthCheckCommand: HostCommandSchema,
  postSyncCommand: HostCommandSchema,
  bundleMethod: z
    .nativeEnum(CloudflareBundleMethod)
    .optional()
    .describe(CLOUDFLARE_CUSTOM_CERTIFICATE_PKI_SYNC_OPTIONS.bundleMethod),
  certificateNameSchema: z
    .string()
    .trim()
    .min(1, "Certificate name schema is required")
    .refine(
      (schema) => {
        if (!schema.includes("{{certificateId}}") && !schema.includes("{{shortCertificateId}}")) {
          return false;
        }

        const testName = buildCertificateNameSchemaTestName(schema);

        const hasForbiddenChars = CLOUDFLARE_CUSTOM_CERTIFICATE_NAMING.FORBIDDEN_CHARACTERS.split("").some((char) =>
          testName.includes(char)
        );

        return CLOUDFLARE_CUSTOM_CERTIFICATE_NAMING.NAME_PATTERN.test(testName) && !hasForbiddenChars;
      },
      {
        message:
          "Certificate name schema must include the {{certificateId}} or {{shortCertificateId}} placeholder and result in names that contain only alphanumeric characters, hyphens (-), and underscores (_) and be 1-255 characters long when compiled for Cloudflare. Available placeholders: {{certificateId}}, {{shortCertificateId}}, {{profileId}}, {{applicationId}}, {{applicationName}}, {{commonName}}"
      }
    )
});

export const CloudflareCustomCertificatePkiSyncSchema = PkiSyncSchema.extend({
  destination: z.literal(PkiSync.CloudflareCustomCertificate),
  destinationConfig: CloudflareCustomCertificatePkiSyncConfigSchema,
  syncOptions: CloudflareCustomCertificatePkiSyncOptionsSchema
});

export const CreateCloudflareCustomCertificatePkiSyncSchema = z.object({
  name: z.string().trim().min(1).max(256),
  description: pkiDescriptionSchema.optional(),
  isAutoSyncEnabled: z.boolean().default(true),
  destinationConfig: CloudflareCustomCertificatePkiSyncConfigSchema,
  syncOptions: CloudflareCustomCertificatePkiSyncOptionsSchema,
  subscriberId: z.string().nullish(),
  connectionId: z.string(),
  projectId: z.string().trim().min(1).optional().describe(openApiHidden()),
  applicationId: z.string().uuid().optional(),
  certificateIds: PkiSyncCertificateIdsSchema.optional(),
  filters: PkiSyncFiltersField
});

export const UpdateCloudflareCustomCertificatePkiSyncSchema = z.object({
  name: z.string().trim().min(1).max(256).optional(),
  description: pkiDescriptionSchema.optional(),
  isAutoSyncEnabled: z.boolean().optional(),
  destinationConfig: CloudflareCustomCertificatePkiSyncConfigSchema.optional(),
  syncOptions: CloudflareCustomCertificatePkiSyncOptionsSchema.optional(),
  subscriberId: z.string().nullish(),
  connectionId: z.string().optional(),
  filters: UpdatePkiSyncFiltersField
});

export const CloudflareCustomCertificatePkiSyncListItemSchema = z.object({
  name: z.literal("Cloudflare Custom SSL Certificate"),
  connection: z.literal(AppConnectionProvider.Cloudflare),
  destination: z.literal(PkiSync.CloudflareCustomCertificate),
  canImportCertificates: z.literal(false),
  canRemoveCertificates: z.literal(true)
});
