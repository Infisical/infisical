import { z } from "zod";

import { HONEY_TOKENS } from "@app/lib/api-docs";

import { HoneyTokenManagedBy } from "../honey-token-enums";

export const OpenAIProjectIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, "OpenAI project ID can only contain letters, numbers, '_' and '-'");

export const OpenAIHoneyTokenCreateConfigSchema = z
  .object({
    managedBy: z
      .literal(HoneyTokenManagedBy.Organization)
      .default(HoneyTokenManagedBy.Organization)
      .describe(HONEY_TOKENS.CONFIG.managedBy),
    connectionId: z.string().uuid().describe(HONEY_TOKENS.CONFIG.connectionId),
    openaiProjectId: OpenAIProjectIdSchema.optional().describe(HONEY_TOKENS.CONFIG.openaiProjectId),
    newOpenAIProjectName: z.string().trim().min(1).max(64).optional().describe(HONEY_TOKENS.CONFIG.newOpenAIProjectName)
  })
  .refine((config) => Boolean(config.openaiProjectId) !== Boolean(config.newOpenAIProjectName), {
    message: "Set either openaiProjectId or newOpenAIProjectName, not both"
  });

export type TOpenAIHoneyTokenCreateConfig = z.infer<typeof OpenAIHoneyTokenCreateConfigSchema>;

export const OpenAIHoneyTokenRowConfigSchema = z.object({
  managedBy: z.literal(HoneyTokenManagedBy.Organization),
  connectionId: z.string().uuid(),
  openaiProjectId: z.string()
});

export const OpenAIHoneyTokenCredentialsSchema = z.object({
  apiKey: z.string()
});

export type TOpenAIHoneyTokenCredentials = z.infer<typeof OpenAIHoneyTokenCredentialsSchema>;

export const OpenAIHoneyTokenDecryptedCredentialsSchema = OpenAIHoneyTokenCredentialsSchema.extend({
  keyId: z.string(),
  serviceAccountId: z.string()
});

export type TOpenAIHoneyTokenDecryptedCredentials = z.infer<typeof OpenAIHoneyTokenDecryptedCredentialsSchema>;

export type TOpenAIList<T> = {
  object: "list";
  data: T[];
  first_id?: string | null;
  last_id?: string | null;
  has_more: boolean;
};

export type TOpenAIProject = {
  id: string;
  name?: string | null;
  status?: string | null;
  archived_at?: number | null;
};

export type TOpenAIProjectRateLimit = {
  id: string;
  model: string;
} & Partial<Record<string, number | string>>;

export type TOpenAIProjectApiKey = {
  id: string;
  last_used_at: number | null;
  owner?: { type?: string; service_account?: { id: string; name?: string } };
};

export type TOpenAIServiceAccountCreateResponse = {
  id: string;
  api_key?: { id: string; value: string } | null;
};
