import { z } from "zod";

import { HoneyTokenManagedBy, HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";

import { BaseHoneyTokenSchema } from "./base-honey-token-schema";

export const OpenAIHoneyTokenSchema = z
  .object({
    type: z.literal(HoneyTokenType.OpenAI),
    managedBy: z.literal(HoneyTokenManagedBy.Organization),
    connectionId: z
      .string({ required_error: "Select an OpenAI connection" })
      .uuid("Select an OpenAI connection"),
    openaiProjectId: z
      .string({ required_error: "Select an OpenAI project" })
      .min(1, "Select an OpenAI project"),
    secretsMapping: z.object({
      apiKey: z.string().trim().min(1, "API Key secret name required")
    })
  })
  .merge(BaseHoneyTokenSchema);
