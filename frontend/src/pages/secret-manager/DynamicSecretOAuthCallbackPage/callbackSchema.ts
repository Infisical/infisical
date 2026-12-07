import { z } from "zod";

// Provider text is cut to what the API accepts rather than dropped, so the provider's explanation still shows.
const providerText = (max: number) =>
  z
    .string()
    .transform((value) => value.slice(0, max))
    .optional()
    .catch(undefined);

export const DynamicSecretOAuthCallbackQueryParamsSchema = z.object({
  code: z.string().min(1).max(4096).optional().catch(undefined),
  state: z.string().min(1).max(256).optional().catch(undefined),
  error: providerText(256),
  error_description: providerText(1024)
});
