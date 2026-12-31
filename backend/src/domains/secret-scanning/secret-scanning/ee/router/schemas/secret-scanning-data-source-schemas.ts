import { z } from "zod";

import { CreateChannelInputSchema, MAX_CHANNELS_PER_ALERT } from "@app/domains/platform/alerting/ce/module";
import { slugSchema } from "@app/server/lib/schemas";

import { SecretScanningAlertEvent } from "../../models/secret-scanning-alert-defaults";
import { SecretScanningDataSources } from "../../models/secret-scanning-api-docs";
import { SecretScanningDataSource } from "../../models/secret-scanning-enums";
import { SecretScanningDataSourceSchemaOpts } from "../../models/secret-scanning-schemas";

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
