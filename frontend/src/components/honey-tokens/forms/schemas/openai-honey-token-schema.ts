import { z } from "zod";

import {
  getOpenAIHoneyTokenProjectError,
  OpenAIHoneyTokenProjectMode
} from "@app/helpers/honeyTokens";
import { HoneyTokenManagedBy, HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";

import { BaseHoneyTokenSchema } from "./base-honey-token-schema";

// Nested so its check runs even while fields on later steps are still empty, which would abort a
// refinement on the whole form.
const OpenAIProjectSchema = z
  .object({
    openaiProjectMode: z.nativeEnum(OpenAIHoneyTokenProjectMode).optional(),
    openaiProjectId: z.string().optional(),
    newOpenAIProjectName: z.string().optional()
  })
  .superRefine((project, ctx) => {
    const error = getOpenAIHoneyTokenProjectError(project);
    if (error)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: error.message, path: [error.field] });
  });

export const OpenAIHoneyTokenSchema = z
  .object({
    type: z.literal(HoneyTokenType.OpenAI),
    managedBy: z.literal(HoneyTokenManagedBy.Organization),
    connectionId: z
      .string({ required_error: "Select an OpenAI connection" })
      .uuid("Select an OpenAI connection"),
    openaiProject: OpenAIProjectSchema,
    secretsMapping: z.object({
      apiKey: z.string().trim().min(1, "API Key secret name required")
    })
  })
  .merge(BaseHoneyTokenSchema);
