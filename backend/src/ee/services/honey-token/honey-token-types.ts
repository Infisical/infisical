import { z } from "zod";

import { HONEY_TOKENS } from "@app/lib/api-docs";
import { isValidAwsRegion } from "@app/lib/aws/region";
import { slugSchema } from "@app/server/lib/schemas";

import { HoneyTokenManagedBy, HoneyTokenType } from "./honey-token-enums";

// The per-token honey_tokens.config column, not the org-level honey_token_configs row (AwsHoneyTokenConfigSchema).
// One object for every type, so API responses and the generated clients keep a single shape. Each provider checks
// its own stricter rowConfigSchema. Every type writes managedBy, which previous releases require when they read a
// row.
export const HoneyTokenRowConfigSchema = z.object({
  managedBy: z.nativeEnum(HoneyTokenManagedBy).describe(HONEY_TOKENS.CONFIG.managedBy),
  connectionId: z.string().uuid().optional().describe(HONEY_TOKENS.CONFIG.connectionId),
  openaiProjectId: z.string().optional().describe(HONEY_TOKENS.CONFIG.openaiProjectId)
});

export type THoneyTokenRowConfig = z.infer<typeof HoneyTokenRowConfigSchema>;

export const getHoneyTokenConfig = (honeyToken: { config?: unknown }) =>
  HoneyTokenRowConfigSchema.parse(honeyToken.config);

export const getHoneyTokenManagedBy = (honeyToken: { config?: unknown }) => getHoneyTokenConfig(honeyToken).managedBy;

export const AwsHoneyTokenEventMetadataSchema = z.object({
  accessKeyId: z.string(),
  eventName: z.string(),
  eventTime: z.string(),
  awsRegion: z.string(),
  sourceIp: z.string().nullable().optional(),
  userAgent: z.string().nullable().optional(),
  username: z.string().nullable().optional(),
  eventSource: z.string().nullable().optional(),
  accountId: z.string().nullable().optional(),
  errorCode: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  eventId: z.string().nullable().optional(),
  requestParameters: z.unknown().nullable().optional()
});

export const HoneyTokenWebhookPayloadSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal(HoneyTokenType.AWS),
    event: AwsHoneyTokenEventMetadataSchema.optional()
  })
]);

export type THoneyTokenWebhookPayload = z.infer<typeof HoneyTokenWebhookPayloadSchema>;

// --- Config schemas (typed shape for the encrypted config blob per provider) ---

export const AwsHoneyTokenConfigSchema = z.object({
  webhookSigningKey: z
    .string()
    .min(1)
    .regex(/^[a-fA-F0-9]+$/, "Signing key must be a hex string"),
  stackName: slugSchema({ max: 128, field: "stackName" }).default("infisical-honey-tokens"),
  awsRegion: z.string().min(1).default("us-east-1").refine(isValidAwsRegion, "Invalid AWS region")
});

export type TAwsHoneyTokenConfig = z.infer<typeof AwsHoneyTokenConfigSchema>;
export type TAwsHoneyTokenConfigInput = z.input<typeof AwsHoneyTokenConfigSchema>;

export const HoneyTokenConfigSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal(HoneyTokenType.AWS),
    config: AwsHoneyTokenConfigSchema
  })
]);

export type THoneyTokenConfig = z.infer<typeof HoneyTokenConfigSchema>;

export type THoneyTokenEventsInput = {
  honeyTokenId: string;
  offset?: number;
  limit?: number;
};
