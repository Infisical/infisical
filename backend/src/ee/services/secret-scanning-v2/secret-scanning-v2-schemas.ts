import { z } from "zod";

import {
  SecretScanningDataSourcesSchema,
  SecretScanningFindingLocationsSchema,
  SecretScanningFindingsSchema,
  SecretScanningResourcesSchema,
  SecretScanningScansSchema
} from "@app/db/schemas";
import { SecretScanningDataSource } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-enums";
import { SecretScanningAlertEvent } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-events";
import { SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-maps";
import { SecretScanningDataSources, SecretScanningFindings } from "@app/lib/api-docs";
import { slugSchema } from "@app/server/lib/schemas";
import { CreateChannelInputSchema } from "@app/server/routes/v1/alert-channel-schemas";
import { MAX_CHANNELS_PER_ALERT } from "@app/services/alert/alert-types";

type SecretScanningDataSourceSchemaOpts = {
  type: SecretScanningDataSource;
  isConnectionRequired: boolean;
};

// The config keys every data source type has; each type's config schema extends this. Each key has a default, so a
// data source saved before the key existed reads as the default. Read them only through `getSecretScanningSharedConfig`:
// the stored config can lack keys its type says are there.
export const SecretScanningSharedConfigSchema = z.object({
  isScanMergeCommitsEnabled: z
    .boolean()
    .default(true)
    .describe(SecretScanningDataSources.CONFIG.SHARED.isScanMergeCommitsEnabled)
});

export const getSecretScanningSharedConfig = ({ config }: { config?: unknown }) =>
  SecretScanningSharedConfigSchema.parse(config ?? {});

export const BaseSecretScanningDataSourceSchema = ({
  type,
  isConnectionRequired
}: SecretScanningDataSourceSchemaOpts) =>
  SecretScanningDataSourcesSchema.omit({
    // unique to provider
    type: true,
    connectionId: true,
    config: true,
    // internal
    encryptedCredentials: true
  }).extend({
    type: z.literal(type),
    connectionId: isConnectionRequired ? z.string().uuid() : z.null(),
    connection: isConnectionRequired
      ? z.object({
          app: z.literal(SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP[type]),
          name: z.string(),
          id: z.string().uuid()
        })
      : z.null()
  });

export const BaseCreateSecretScanningDataSourceSchema = ({
  type,
  isConnectionRequired
}: SecretScanningDataSourceSchemaOpts) =>
  z.object({
    name: slugSchema({ field: "name" }).describe(SecretScanningDataSources.CREATE(type).name),
    projectId: z
      .string()
      .trim()
      .min(1, "Project ID required")
      .optional()
      .describe(SecretScanningDataSources.CREATE(type).projectId),
    description: z
      .string()
      .trim()
      .max(256, "Description cannot exceed 256 characters")
      .nullish()
      .describe(SecretScanningDataSources.CREATE(type).description),
    connectionId: isConnectionRequired
      ? z.string().uuid().describe(SecretScanningDataSources.CREATE(type).connectionId)
      : z.undefined(),
    isAutoScanEnabled: z.boolean().optional().describe(SecretScanningDataSources.CREATE(type).isAutoScanEnabled),
    isHistoricalScanEnabled: z
      .boolean()
      .optional()
      .describe(SecretScanningDataSources.CREATE(type).isHistoricalScanEnabled),
    isScanNewCommitsEnabled: z
      .boolean()
      .optional()
      .describe(SecretScanningDataSources.CREATE(type).isScanNewCommitsEnabled),
    isDiscoveryEnabled: z.boolean().optional().describe(SecretScanningDataSources.CREATE(type).isDiscoveryEnabled),
    alerts: z
      .array(
        z.object({
          eventType: z
            .nativeEnum(SecretScanningAlertEvent)
            .describe(SecretScanningDataSources.CREATE(type).alertEventType),
          channels: z
            .array(CreateChannelInputSchema)
            .min(1, "Each alert needs at least one channel")
            .max(MAX_CHANNELS_PER_ALERT)
            .describe(SecretScanningDataSources.CREATE(type).alertChannels)
        })
      )
      .max(Object.values(SecretScanningAlertEvent).length)
      .refine(
        (alerts) => new Set(alerts.map((alert) => alert.eventType)).size === alerts.length,
        "alerts lists the same event more than once"
      )
      .optional()
      .describe(SecretScanningDataSources.CREATE(type).alerts)
  });

export const BaseUpdateSecretScanningDataSourceSchema = (type: SecretScanningDataSource) =>
  z.object({
    name: slugSchema({ field: "name" }).describe(SecretScanningDataSources.UPDATE(type).name).optional(),
    description: z
      .string()
      .trim()
      .max(256, "Description cannot exceed 256 characters")
      .nullish()
      .describe(SecretScanningDataSources.UPDATE(type).description),
    isAutoScanEnabled: z.boolean().optional().describe(SecretScanningDataSources.UPDATE(type).isAutoScanEnabled),
    isHistoricalScanEnabled: z
      .boolean()
      .optional()
      .describe(SecretScanningDataSources.UPDATE(type).isHistoricalScanEnabled),
    isScanNewCommitsEnabled: z
      .boolean()
      .optional()
      .describe(SecretScanningDataSources.UPDATE(type).isScanNewCommitsEnabled),
    isDiscoveryEnabled: z.boolean().optional().describe(SecretScanningDataSources.UPDATE(type).isDiscoveryEnabled)
  });

export const GitRepositoryScanFindingDetailsSchema = z.object({
  description: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  startColumn: z.number(),
  endColumn: z.number(),
  file: z.string(),
  link: z.string(),
  symlinkFile: z.string(),
  commit: z.string(),
  entropy: z.number(),
  author: z.string(),
  email: z.string(),
  date: z.string(),
  message: z.string(),
  tags: z.string().array(),
  ruleID: z.string(),
  fingerprint: z.string()
});

export const BaseSecretScanningFindingSchema = SecretScanningFindingsSchema.omit({
  secretFindingBlindIndex: true,
  details: true
}).extend({
  // still returned for clients built before locations; removed with the columns
  fingerprint: z.string().describe(SecretScanningFindings.DEPRECATED_FIRST_LOCATION),
  scanId: z.string().uuid().describe(SecretScanningFindings.DEPRECATED_FIRST_LOCATION),
  projectId: z.string(),
  dataSourceId: z.string().uuid().describe(SecretScanningFindings.DEPRECATED_NAMED_RESOURCE),
  dataSourceName: z.string().describe(SecretScanningFindings.DEPRECATED_NAMED_RESOURCE),
  resourceName: z.string().describe(SecretScanningFindings.DEPRECATED_NAMED_RESOURCE),
  locationCount: z.number(),
  resources: z
    .object({
      id: z.string().uuid(),
      name: z.string(),
      dataSourceId: z.string().uuid(),
      dataSourceName: z.string(),
      dataSourceType: z.string(),
      locationCount: z.number()
    })
    .array()
    .describe(SecretScanningFindings.RESOURCES)
});

export const SecretScanningFindingLocationSchema = SecretScanningFindingLocationsSchema.extend({
  details: GitRepositoryScanFindingDetailsSchema,
  resourceName: z.string()
});

export const SecretScanningResourceSchema = SecretScanningResourcesSchema;

export const SecretScanningScanSchema = SecretScanningScansSchema.omit({
  lastScannedCommit: true,
  lastScannedCommitDigest: true,
  progressUpdatedAt: true,
  metadata: true
});
