import { z } from "zod";

export const DynamicSecretOAuthCallbackQueryParamsSchema = z.object({
  code: z.string().min(1).max(4096).optional().catch(undefined),
  state: z.string().min(1).max(2048).optional().catch(undefined),
  error: z.string().max(1024).optional().catch(undefined),
  error_description: z.string().max(4096).optional().catch(undefined)
});
