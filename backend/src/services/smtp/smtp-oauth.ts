import { isAxiosError } from "axios";
import { z } from "zod";

import { request } from "@app/lib/config/request";

export type TSmtpOAuthConfig = {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  scope?: string;
  refreshToken?: string;
};

type TProvisionCallback = (
  user: string,
  renew: boolean,
  callback: (err: Error | null, accessToken?: string, expires?: number) => void
) => void;

type TSmtpOAuthToken = { accessToken: string; expiresAt: number };

const TOKEN_REQUEST_TIMEOUT_MS = 15_000;
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const MAX_ERROR_DETAIL_LENGTH = 300;

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.coerce.number().positive().optional(),
  refresh_token: z.string().min(1).optional()
});

const tokenEndpointHost = (tokenUrl: string) => {
  try {
    return new URL(tokenUrl).host;
  } catch {
    return "the token endpoint";
  }
};

// The request body holds the client secret and refresh token, so the axios error (which carries its config) must
// never be rethrown or logged as is.
const toTokenError = (err: unknown, tokenUrl: string) => {
  const prefix = `SMTP OAuth token request to ${tokenEndpointHost(tokenUrl)} failed`;
  if (err instanceof z.ZodError) {
    return new Error(`${prefix}: the response did not contain an access token.`);
  }
  if (!isAxiosError(err)) {
    return new Error(`${prefix}: ${err instanceof Error ? err.message : "unknown error"}`);
  }
  const body = err.response?.data as { error?: unknown; error_description?: unknown } | undefined;
  const detail = [body?.error, body?.error_description]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(": ")
    .slice(0, MAX_ERROR_DETAIL_LENGTH);
  const status = err.response ? ` with status ${err.response.status}` : "";
  return new Error(`${prefix}${status}: ${detail || err.message}`);
};

/**
 * Fetches SMTP access tokens from any OAuth 2.0 token endpoint. With a refresh token it uses the refresh token grant
 * (Google Workspace, delegated Microsoft 365); without one it uses the client credentials grant (Microsoft 365
 * app-only access).
 */
export const createSmtpOAuthTokenFetcher = (cfg: TSmtpOAuthConfig) => {
  // Providers that rotate refresh tokens return the next one with each access token.
  let { refreshToken } = cfg;

  return async (): Promise<TSmtpOAuthToken> => {
    const params = new URLSearchParams({ client_id: cfg.clientId });
    if (cfg.clientSecret) params.set("client_secret", cfg.clientSecret);
    if (cfg.scope) params.set("scope", cfg.scope);
    if (refreshToken) {
      params.set("grant_type", "refresh_token");
      params.set("refresh_token", refreshToken);
    } else {
      params.set("grant_type", "client_credentials");
    }

    try {
      const { data } = await request.post<unknown>(cfg.tokenUrl, params.toString(), {
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        timeout: TOKEN_REQUEST_TIMEOUT_MS
      });
      const token = TokenResponseSchema.parse(data);
      if (token.refresh_token) refreshToken = token.refresh_token;

      return {
        accessToken: token.access_token,
        // 0 tells nodemailer the lifetime is unknown: it keeps the token until the server rejects it.
        expiresAt: token.expires_in ? Date.now() + Math.max(token.expires_in * 1000 - TOKEN_EXPIRY_SKEW_MS, 0) : 0
      };
    } catch (err) {
      throw toTokenError(err, cfg.tokenUrl);
    }
  };
};

// nodemailer only keeps a token for the sends of one transport (verify() starts from scratch every time), so the token
// is cached here and fetched again once it expires or the server rejects it (`renew`).
export const createSmtpOAuthProvisionCallback = (cfg: TSmtpOAuthConfig): TProvisionCallback => {
  const fetchToken = createSmtpOAuthTokenFetcher(cfg);
  let cached: TSmtpOAuthToken | undefined;
  let inFlight: Promise<TSmtpOAuthToken> | undefined;

  const getToken = async (renew: boolean) => {
    if (!renew && cached && (!cached.expiresAt || cached.expiresAt > Date.now())) return cached;
    inFlight ??= fetchToken()
      .then((token) => {
        cached = token;
        return token;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };

  return (_user, renew, callback) => {
    getToken(renew).then(
      ({ accessToken, expiresAt }) => callback(null, accessToken, expiresAt),
      (err: Error) => callback(err)
    );
  };
};
