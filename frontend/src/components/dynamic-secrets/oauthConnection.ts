import { z } from "zod";

// keep in sync with DYNAMIC_SECRET_OAUTH_CALLBACK_PATH in the backend, which sends it to providers as the redirect URI
export const DYNAMIC_SECRET_OAUTH_CALLBACK_PATH = "/dynamic-secrets/oauth/callback";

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

// The warning shown when deleting a connection left tokens the provider didn't revoke
export const unrevokedTokens = (isRefreshTokenRevoked: boolean, isAccessTokenRevoked: boolean) =>
  !isRefreshTokenRevoked && !isAccessTokenRevoked
    ? "the refresh and access tokens, so they may still work until they expire"
    : `the ${isRefreshTokenRevoked ? "access" : "refresh"} token, so it may still work until it expires`;
