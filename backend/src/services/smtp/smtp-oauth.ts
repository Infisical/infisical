import { isAxiosError } from "axios";
import type { XOAuth2ProvisionCallback } from "nodemailer/lib/xoauth2";
import { z } from "zod";

import { request } from "@app/lib/config/request";

export type TSmtpOAuthConfig = {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  scope?: string;
  refreshToken?: string;
};

type TSmtpOAuthToken = { accessToken: string; expiresAt: number };

export type TSmtpOAuthRefreshTokenSeed = { tokenUrl: string; clientId: string; refreshToken: string };

export type TSmtpOAuthRefreshTokenStore = {
  // runs `exchangeFn` with the newest refresh token for `seed` and keeps the one it returns, one exchange at a time
  // across all pods
  exchange: <T>(
    seed: TSmtpOAuthRefreshTokenSeed,
    exchangeFn: (refreshToken: string) => Promise<{ value: T; nextRefreshToken?: string }>
  ) => Promise<T>;
};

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

// the axios error carries the request body (client secret, refresh token), so never rethrow or log it as is
const toTokenError = (err: unknown, tokenUrl: string, secrets: (string | undefined)[]) => {
  // some providers echo the bad credential back in error_description
  const redact = (text: string) =>
    secrets
      .filter((secret): secret is string => Boolean(secret))
      .flatMap((secret) => [secret, encodeURIComponent(secret), new URLSearchParams({ s: secret }).toString().slice(2)])
      .reduce((redacted, secret) => redacted.split(secret).join("[redacted]"), text);

  const prefix = `SMTP OAuth token request to ${tokenEndpointHost(tokenUrl)} failed`;
  if (err instanceof z.ZodError) {
    return new Error(`${prefix}: the response did not contain an access token.`);
  }
  if (!isAxiosError(err)) {
    return new Error(`${prefix}: ${err instanceof Error ? redact(err.message) : "unknown error"}`);
  }
  const body = err.response?.data as { error?: unknown; error_description?: unknown } | undefined;
  const detail = [body?.error, body?.error_description]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(": ");
  const status = err.response ? ` with status ${err.response.status}` : "";
  // redact before cutting, or a secret split by the cut would get through
  return new Error(`${prefix}${status}: ${redact(detail || err.message).slice(0, MAX_ERROR_DETAIL_LENGTH)}`);
};

// refresh token grant covers Google Workspace and delegated Microsoft 365, client credentials covers Microsoft 365
// app-only access
export const createSmtpOAuthTokenFetcher = (cfg: TSmtpOAuthConfig, refreshTokens: TSmtpOAuthRefreshTokenStore) => {
  const requestToken = async (refreshToken?: string) => {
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
      const value: TSmtpOAuthToken = {
        accessToken: token.access_token,
        // 0 = unknown lifetime, nodemailer keeps the token until the server rejects it
        expiresAt: token.expires_in ? Date.now() + Math.max(token.expires_in * 1000 - TOKEN_EXPIRY_SKEW_MS, 0) : 0
      };
      return { value, nextRefreshToken: token.refresh_token };
    } catch (err) {
      throw toTokenError(err, cfg.tokenUrl, [cfg.clientSecret, refreshToken]);
    }
  };

  return async (): Promise<TSmtpOAuthToken> => {
    const { tokenUrl, clientId, refreshToken } = cfg;
    if (!refreshToken) return (await requestToken()).value;
    return refreshTokens.exchange({ tokenUrl, clientId, refreshToken }, requestToken);
  };
};

// nodemailer drops its own token cache on every verify(), so cache it here and refetch on expiry or when the server
// rejects it (`renew`)
export const createSmtpOAuthProvisionCallback = (
  cfg: TSmtpOAuthConfig,
  refreshTokens: TSmtpOAuthRefreshTokenStore
): XOAuth2ProvisionCallback => {
  const fetchToken = createSmtpOAuthTokenFetcher(cfg, refreshTokens);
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
