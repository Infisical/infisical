import { z } from "zod";

import {
  SecretScanningDataSourcesSchema,
  SecretScanningFindingLocationsSchema,
  SecretScanningFindingsSchema,
  SecretScanningResourcesSchema,
  SecretScanningScansSchema
} from "@app/db/schemas";

import { SecretScanningDataSources, SecretScanningFindings } from "./secret-scanning-api-docs";
import { SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP } from "./secret-scanning-connection-map";
import { SecretScanningDataSource } from "./secret-scanning-enums";

export type SecretScanningDataSourceSchemaOpts = {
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
