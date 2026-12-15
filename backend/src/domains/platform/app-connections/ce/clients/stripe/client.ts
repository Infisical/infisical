import crypto from "node:crypto";

import { AxiosError, AxiosRequestConfig } from "axios";

import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { StripeConnectionMethod } from "../../models/providers/stripe/stripe-connection-enums";
import {
  TStripeConnectionConfig,
  TStripeConnectionCredentials
} from "../../models/providers/stripe/stripe-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { stripeOAuthErrorCode, throwStripeApiKeyManagementError } from "./errors";

// The Managed API Keys API is in private preview and is only served under a preview API version.
export const STRIPE_PREVIEW_API_VERSION = "2026-08-26.preview";

export const STRIPE_API_KEYS_URL = `${IntegrationUrls.STRIPE_API_URL}/v2/iam/api_keys`;

type TStripeOAuthTokenResponse = {
  refresh_token?: string;
  // The initial exchange names the account stripe_user_id; the refresh grant names it account_id.
  stripe_user_id?: string;
  account_id?: string;
};

export const stripeConnectionOption = ({
  INF_APP_CONNECTION_STRIPE_OAUTH_CLIENT_ID,
  INF_APP_CONNECTION_STRIPE_OAUTH_AUTHORIZE_URL
}: {
  INF_APP_CONNECTION_STRIPE_OAUTH_CLIENT_ID?: string;
  INF_APP_CONNECTION_STRIPE_OAUTH_AUTHORIZE_URL?: string;
}) => {
  return {
    name: "Stripe" as const,
    app: AppConnectionProvider.Stripe as const,
    methods: Object.values(StripeConnectionMethod) as [StripeConnectionMethod.OAuth],
    oauthClientId: INF_APP_CONNECTION_STRIPE_OAUTH_CLIENT_ID,
    // A published app's install link is the marketplace URL plus the client ID, which the frontend
    // appends along with the redirect URI it is actually on. Only the test-mode and sandbox links
    // are per-app strings out of the Stripe dashboard, so those are the override.
    oauthAuthorizeUrl: INF_APP_CONNECTION_STRIPE_OAUTH_AUTHORIZE_URL || IntegrationUrls.STRIPE_APP_AUTHORIZE_URL
  };
};

export const stripeSecretKey = (INF_APP_CONNECTION_STRIPE_SECRET_KEY?: string) => {
  if (!INF_APP_CONNECTION_STRIPE_SECRET_KEY) {
    throw new ExternalSystemError({
      message: "Stripe is not configured on this instance. Set the Stripe App Connection credentials to enable it."
    });
  }

  return INF_APP_CONNECTION_STRIPE_SECRET_KEY;
};

/**
 * The Infisical Stripe App acting on a customer's account, named by Stripe-Context. This key reaches
 * every account the app is installed on, so callers must run StripeClient.assertAuthorized first.
 * Stripe only serves the Managed API Keys API to the app's own key, not to OAuth access tokens.
 */
export const stripeAppRequestConfig = (
  accountId: string,
  INF_APP_CONNECTION_STRIPE_SECRET_KEY?: string
): AxiosRequestConfig => ({
  headers: {
    Authorization: `Bearer ${stripeSecretKey(INF_APP_CONNECTION_STRIPE_SECRET_KEY)}`,
    "Stripe-Version": STRIPE_PREVIEW_API_VERSION,
    "Stripe-Context": accountId
  }
});

/** A rotated merchant key acting as itself, so it carries neither of the app's headers. */
export const stripeMerchantRequestConfig = (apiKey: string): AxiosRequestConfig => ({
  headers: { Authorization: `Bearer ${apiKey}` }
});

export const withIdempotencyKey = (config: AxiosRequestConfig): AxiosRequestConfig => ({
  ...config,
  headers: { ...config.headers, "Idempotency-Key": crypto.randomUUID() }
});

// Long enough to cover a slow token call, which is the only thing done while holding it.
const REFRESH_LOCK_DURATION_MS = 30 * 1000;

// Another refresh for the same connection holds the lock for one token call, so waiting up to about
// fifteen seconds rides out a queue of several without turning a stuck lock into a hung rotation.
const REFRESH_LOCK_SETTINGS = { retryCount: 60, retryDelay: 250, retryJitter: 100 };

export type TStripeClientDeps = {
  connectionAccessService: TRefreshedCredentialsWriter;
  kmsDataKeyService: TKmsDataKeyService;
  keyStore: Pick<TKeyStoreFactory, "acquireLock">;
  instanceConfigService: TInstanceConfigService;
};

// Validating a new connection's authorization code needs no stored connection
type TStripeValidationDeps = Pick<TStripeClientDeps, "instanceConfigService">;

const requestStripeTokens = async (params: Record<string, string>, INF_APP_CONNECTION_STRIPE_SECRET_KEY?: string) => {
  const { data } = await request.post<TStripeOAuthTokenResponse>(
    IntegrationUrls.STRIPE_TOKEN_URL,
    new URLSearchParams(params),
    {
      headers: {
        Authorization: `Bearer ${stripeSecretKey(INF_APP_CONNECTION_STRIPE_SECRET_KEY)}`,
        "Content-Type": "application/x-www-form-urlencoded"
      }
    }
  );

  return data;
};

/**
 * The exchange is also the only proof that the installer controls the account they are claiming: a
 * client-supplied account ID would be unverified.
 */
const exchangeStripeOAuthCode = async (
  code: string,
  INF_APP_CONNECTION_STRIPE_SECRET_KEY?: string
): Promise<TStripeConnectionCredentials> => {
  let data: TStripeOAuthTokenResponse;

  try {
    data = await requestStripeTokens({ grant_type: "authorization_code", code }, INF_APP_CONNECTION_STRIPE_SECRET_KEY);
  } catch (error) {
    if (!(error instanceof AxiosError)) throw error;

    const errorCode = stripeOAuthErrorCode(error);

    logger.warn(
      `exchangeStripeOAuthCode: Stripe rejected the authorization code [status=${error.response?.status}] [error=${errorCode}]`
    );

    throw new RuleViolationError({
      message:
        errorCode === "invalid_grant"
          ? "The Stripe authorization expired or was already used. Install the app from Stripe again to reconnect."
          : `Stripe rejected the app installation (status ${error.response?.status ?? "unknown"}). Install the app from Stripe again to reconnect.`
    });
  }

  const accountId = data?.stripe_user_id ?? data?.account_id;

  if (!accountId || !data.refresh_token) {
    throw new RuleViolationError({
      message:
        "Stripe did not return an account ID and refresh token for the installed app. Reinstall the app and try again."
    });
  }

  return { accountId, refreshToken: data.refresh_token };
};

/**
 * Probes the Managed API Keys API with the same credentials rotation will use, so a connection that
 * cannot manage keys fails here rather than at rotation time.
 */
const assertCanManageApiKeys = async (accountId: string, INF_APP_CONNECTION_STRIPE_SECRET_KEY?: string) => {
  try {
    await request.get(STRIPE_API_KEYS_URL, stripeAppRequestConfig(accountId, INF_APP_CONNECTION_STRIPE_SECRET_KEY));
  } catch (error) {
    throwStripeApiKeyManagementError(accountId, error);
  }
};

/** Acts for the Infisical Stripe App on one connection's Stripe account. */
export class StripeClient {
  constructor(connection: { id: string }, deps: TStripeClientDeps);

  constructor(connection: TStripeConnectionConfig, deps: TStripeValidationDeps);

  constructor(
    private readonly connection: { id: string } | TStripeConnectionConfig,
    private readonly deps: TStripeClientDeps | TStripeValidationDeps
  ) {}

  async validateCredentials() {
    const config = this.connection as TStripeConnectionConfig;
    const { INF_APP_CONNECTION_STRIPE_SECRET_KEY } = await this.deps.instanceConfigService.getOverridableEnv();
    const credentials = await exchangeStripeOAuthCode(config.credentials.code, INF_APP_CONNECTION_STRIPE_SECRET_KEY);

    await assertCanManageApiKeys(credentials.accountId, INF_APP_CONNECTION_STRIPE_SECRET_KEY);

    return credentials;
  }

  /**
   * Every call Infisical makes to the Managed API Keys API uses the app's own key, which works on any
   * account that has the app installed. Stripe revokes a connection's refresh token when the app is
   * uninstalled and never restores it on a reinstall, so refreshing before each operation is what
   * stops a connection made before an uninstall from acting on the account again. A cached result
   * would leave that window open, so this always goes to Stripe.
   *
   * Refresh tokens are single-use, so two operations on one connection must not refresh at once: the
   * second would present a token the first just spent. The lock is held only around the token call and
   * the write that stores its result, and is in Redis because a database lock would hold a connection
   * open across the HTTP call.
   */
  async assertAuthorized(): Promise<void> {
    const { id: connectionId } = this.connection as { id: string };
    const { keyStore } = this.deps as TStripeClientDeps;
    let lock: Awaited<ReturnType<TStripeClientDeps["keyStore"]["acquireLock"]>>;

    try {
      lock = await keyStore.acquireLock(
        [KeyStorePrefixes.StripeConnectionRefreshLock(connectionId)],
        REFRESH_LOCK_DURATION_MS,
        REFRESH_LOCK_SETTINGS
      );
    } catch {
      throw new RuleViolationError({
        message: "Another operation on this Stripe connection is still in progress. Try again shortly."
      });
    }

    try {
      await this.refresh();
    } finally {
      await lock.release().catch((error) => {
        logger.warn(
          error,
          `assertStripeConnectionAuthorized: failed to release the refresh lock [connectionId=${connectionId}]`
        );
      });
    }
  }

  /**
   * Read from the primary, since the connection's last refresh may have written the token a moment ago
   * and a replica that has not caught up would hand back one Stripe has already spent.
   */
  private async getStoredConnection() {
    const { id: connectionId } = this.connection as { id: string };
    const { connectionAccessService } = this.deps as TStripeClientDeps;
    const appConnection = await connectionAccessService.reveal(connectionId, { readFrom: ReadFrom.Primary });

    if (!appConnection) {
      throw new EntityNotFoundError({ message: `Connection with ID '${connectionId}' not found` });
    }

    if (appConnection.app !== AppConnectionProvider.Stripe) {
      throw new RuleViolationError({ message: `Connection with ID '${connectionId}' is not a Stripe connection` });
    }

    const credentials = appConnection.credentials as TStripeConnectionCredentials;

    return { appConnection, credentials };
  }

  private async refresh() {
    const { id: connectionId } = this.connection as { id: string };
    const deps = this.deps as TStripeClientDeps;
    const { appConnection, credentials } = await this.getStoredConnection();
    const { accountId } = credentials;
    const { INF_APP_CONNECTION_STRIPE_SECRET_KEY } = await deps.instanceConfigService.getOverridableEnv();

    let data: TStripeOAuthTokenResponse;

    try {
      data = await requestStripeTokens(
        { grant_type: "refresh_token", refresh_token: credentials.refreshToken },
        INF_APP_CONNECTION_STRIPE_SECRET_KEY
      );
    } catch (error) {
      if (!(error instanceof AxiosError)) throw error;

      const errorCode = stripeOAuthErrorCode(error);

      logger.warn(
        `assertStripeConnectionAuthorized: Stripe rejected the token refresh [connectionId=${connectionId}] [accountId=${accountId}] [status=${error.response?.status}] [error=${errorCode}]`
      );

      throw new RuleViolationError({
        message:
          errorCode === "invalid_grant"
            ? `Infisical is no longer authorized on Stripe account '${accountId}'. This happens when the Infisical app is uninstalled from the Stripe account. Reinstall the app and reconnect this connection.`
            : `Infisical could not confirm its access to Stripe account '${accountId}' (status ${error.response?.status ?? "unknown"}). Try again shortly.`
      });
    }

    const returnedAccountId = data?.stripe_user_id ?? data?.account_id;

    if (returnedAccountId && returnedAccountId !== accountId) {
      throw new RuleViolationError({
        message: `Stripe returned tokens for account '${returnedAccountId}', but this connection is bound to '${accountId}'. Reconnect the app on the original account.`
      });
    }

    if (!data?.refresh_token) {
      throw new RuleViolationError({
        message: `Stripe did not return a new refresh token for account '${accountId}'. Reconnect the app and try again.`
      });
    }

    try {
      await deps.connectionAccessService.saveRefreshedCredentials(appConnection.id, {
        accountId,
        refreshToken: data.refresh_token
      });
    } catch (error) {
      // Stripe has already spent the stored token, so the connection cannot recover from this on its own.
      logger.error(
        error,
        `assertStripeConnectionAuthorized: failed to store the refreshed Stripe token [connectionId=${connectionId}] [accountId=${accountId}]`
      );
      throw new RuleViolationError({
        message: `Infisical refreshed its access to Stripe account '${accountId}' but could not save it. Reinstall the app and reconnect this connection.`
      });
    }
  }
}
