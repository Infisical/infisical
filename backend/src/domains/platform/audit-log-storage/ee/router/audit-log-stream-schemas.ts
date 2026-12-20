import { z } from "zod";

import { AuditLogStreamsSchema } from "@app/db/schemas";
import { AUDIT_LOG_STREAMS } from "@app/lib/api-docs";

import { LogProvider, MASKED_CREDENTIAL_VALUE, StreamMode } from "../models/audit-log-stream";
import { AzureCredentialsSchema } from "../models/providers/azure-credentials";
import { CriblCredentialsSchema } from "../models/providers/cribl-credentials";
import { CustomCredentialsSchema } from "../models/providers/custom-credentials";
import { DatadogCredentialsSchema } from "../models/providers/datadog-credentials";
import { LOG_PROVIDER_NAMES } from "../models/providers/provider-names";
import { SplunkCredentialsSchema } from "../models/providers/splunk-credentials";
import { SumoLogicCredentialsSchema } from "../models/providers/sumo-logic-credentials";
import { AuditLogStreamProduct } from "../models/stream-filters";

// An object, so new filter dimensions can be added without a migration. No products, or an empty list, streams
// every product; session activity is opt-in.
export const AuditLogStreamFiltersSchema = z.object({
  products: z.nativeEnum(AuditLogStreamProduct).array().optional().describe(AUDIT_LOG_STREAMS.FILTERS.products),
  pamSessionActivity: z
    .object({
      includeOutput: z.boolean().describe(AUDIT_LOG_STREAMS.FILTERS.pamSessionActivity.includeOutput)
    })
    .nullish()
    .describe(AUDIT_LOG_STREAMS.FILTERS.pamSessionActivity.desc)
});

const BaseProviderSchema = AuditLogStreamsSchema.omit({
  encryptedCredentials: true,
  provider: true,

  // Re-added below with a typed schema (the generated column type is z.unknown()).
  filters: true,

  // Columns of the archived pre-credentials streams.
  encryptedHeadersAlgorithm: true,
  encryptedHeadersCiphertext: true,
  encryptedHeadersIV: true,
  encryptedHeadersKeyEncoding: true,
  encryptedHeadersTag: true,
  url: true
}).extend({
  filters: AuditLogStreamFiltersSchema.nullable().optional()
});

const baseOf = <P extends LogProvider>(provider: P) => BaseProviderSchema.extend({ provider: z.literal(provider) });

const listItemOf = <P extends LogProvider>(provider: P) =>
  z.object({ name: z.literal(LOG_PROVIDER_NAMES[provider]), provider: z.literal(provider) });

// Every stream read goes out through its provider's sanitized schema, which drops or masks that provider's secret.
export const SanitizedAzureProviderSchema = baseOf(LogProvider.Azure).extend({
  credentials: AzureCredentialsSchema.pick({ tenantId: true, clientId: true, dceUrl: true, dcrId: true, cltName: true })
});

export const SanitizedCriblProviderSchema = baseOf(LogProvider.Cribl).extend({
  credentials: CriblCredentialsSchema.pick({ url: true })
});

export const SanitizedCustomProviderSchema = baseOf(LogProvider.Custom).extend({
  credentials: z.object({
    url: CustomCredentialsSchema.shape.url,
    headers: CustomCredentialsSchema.shape.headers.transform((headers) =>
      headers.map((header) => ({ ...header, value: MASKED_CREDENTIAL_VALUE }))
    )
  })
});

export const SanitizedDatadogProviderSchema = baseOf(LogProvider.Datadog).extend({
  credentials: DatadogCredentialsSchema.pick({ url: true })
});

export const SanitizedSplunkProviderSchema = baseOf(LogProvider.Splunk).extend({
  credentials: SplunkCredentialsSchema.pick({ hostname: true, port: true })
});

export const SanitizedSumoLogicProviderSchema = baseOf(LogProvider.SumoLogic).extend({
  credentials: z.object({
    url: SumoLogicCredentialsSchema.shape.url,
    token: SumoLogicCredentialsSchema.shape.token.transform(() => MASKED_CREDENTIAL_VALUE)
  })
});

export const SanitizedAuditLogStreamSchema = z.union([
  SanitizedCustomProviderSchema,
  SanitizedDatadogProviderSchema,
  SanitizedSplunkProviderSchema,
  SanitizedAzureProviderSchema,
  SanitizedCriblProviderSchema,
  SanitizedSumoLogicProviderSchema
]);

export const ProviderOptionsSchema = z.discriminatedUnion("provider", [
  listItemOf(LogProvider.Custom),
  listItemOf(LogProvider.Datadog),
  listItemOf(LogProvider.Splunk),
  listItemOf(LogProvider.Azure),
  listItemOf(LogProvider.Cribl),
  listItemOf(LogProvider.SumoLogic)
]);

// streamMode only upgrades a migrated single delivery stream to batch.
const updateOf = <C extends z.ZodTypeAny>(credentials: C) =>
  z.object({ credentials, streamMode: z.nativeEnum(StreamMode).optional() });

export const AzureStreamSchemas = {
  create: z.object({ credentials: AzureCredentialsSchema }),
  update: updateOf(AzureCredentialsSchema),
  sanitized: SanitizedAzureProviderSchema
};

export const CriblStreamSchemas = {
  create: z.object({ credentials: CriblCredentialsSchema }),
  update: updateOf(CriblCredentialsSchema),
  sanitized: SanitizedCriblProviderSchema
};

export const CustomStreamSchemas = {
  create: z.object({ credentials: CustomCredentialsSchema }),
  update: updateOf(CustomCredentialsSchema),
  sanitized: SanitizedCustomProviderSchema
};

export const DatadogStreamSchemas = {
  create: z.object({ credentials: DatadogCredentialsSchema }),
  update: updateOf(DatadogCredentialsSchema),
  sanitized: SanitizedDatadogProviderSchema
};

export const SplunkStreamSchemas = {
  create: z.object({ credentials: SplunkCredentialsSchema }),
  update: updateOf(SplunkCredentialsSchema),
  sanitized: SanitizedSplunkProviderSchema
};

export const SumoLogicStreamSchemas = {
  create: z.object({ credentials: SumoLogicCredentialsSchema }),
  update: z.object({ credentials: SumoLogicCredentialsSchema }),
  sanitized: SanitizedSumoLogicProviderSchema
};
