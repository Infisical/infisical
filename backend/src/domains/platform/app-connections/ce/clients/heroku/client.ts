import { AxiosError, AxiosResponse } from "axios";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { HerokuConnectionMethod } from "../../models/providers/heroku/heroku-connection-enums";
import {
  THerokuApp,
  THerokuConnection,
  THerokuConnectionConfig
} from "../../models/providers/heroku/heroku-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";

interface HerokuOAuthTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token: string;
  token_type: string;
  user_id: string;
  session_nonce: string;
}

export type THerokuClientDeps = {
  connectionAccessService: TRefreshedCredentialsWriter;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
};

// Validating a connection's config needs no stored connection, so it never writes refreshed credentials
type THerokuValidationDeps = Pick<THerokuClientDeps, "instanceConfigService">;

export const herokuConnectionOption = ({
  INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID
}: {
  INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID?: string;
}) => {
  return {
    name: "Heroku" as const,
    app: AppConnectionProvider.Heroku as const,
    methods: Object.values(HerokuConnectionMethod) as [HerokuConnectionMethod.AuthToken, HerokuConnectionMethod.OAuth],
    oauthClientId: INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID
  };
};

/** Talks to the Heroku Platform API as one connection: an auth token, or OAuth with refresh. */
export class HerokuClient {
  constructor(connection: THerokuConnection, deps: THerokuClientDeps);

  constructor(connection: THerokuConnectionConfig, deps: THerokuValidationDeps);

  constructor(
    private readonly connection: THerokuConnection | THerokuConnectionConfig,
    private readonly deps: THerokuClientDeps | THerokuValidationDeps
  ) {}

  /** Trades the refresh token for a new auth token and stores both on the connection. */
  async refreshAuthToken(refreshToken: string): Promise<string> {
    const { id: appId } = this.connection as THerokuConnection;
    const { connectionAccessService } = this.deps as THerokuClientDeps;
    const { INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_SECRET } = await this.deps.instanceConfigService.getOverridableEnv();

    const payload = {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_secret: INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_SECRET
    };

    const { data } = await request.post<{ access_token: string; expires_in: number }>(
      IntegrationUrls.HEROKU_TOKEN_URL,
      payload,
      {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded"
        }
      }
    );

    await connectionAccessService.saveRefreshedCredentials(appId, {
      refreshToken,
      authToken: data.access_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000 - 60000)
    });

    return data.access_token;
  }

  async validateCredentials() {
    const { credentials: inputCredentials, method } = this.connection as THerokuConnectionConfig;

    let authToken: string;
    let oauthData: HerokuOAuthTokenResponse | null = null;

    if (method === HerokuConnectionMethod.OAuth && "code" in inputCredentials) {
      oauthData = await this.exchangeOAuthCode(inputCredentials.code);
      authToken = oauthData.access_token;
    } else if (method === HerokuConnectionMethod.AuthToken && "authToken" in inputCredentials) {
      authToken = inputCredentials.authToken;
    } else {
      throw new RuleViolationError({
        message: "Invalid credentials for the selected connection method"
      });
    }

    let response: AxiosResponse<THerokuApp[]> | null = null;

    try {
      response = await request.get<THerokuApp[]>(`${IntegrationUrls.HEROKU_API_URL}/apps`, {
        headers: {
          Authorization: `Bearer ${authToken}`,
          Accept: "application/vnd.heroku+json; version=3"
        }
      });
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    if (!response?.data) {
      throw new ExternalSystemError({
        message: "Failed to get apps: Response was empty"
      });
    }

    if (method === HerokuConnectionMethod.OAuth && oauthData) {
      return {
        authToken,
        refreshToken: oauthData.refresh_token,
        expiresIn: oauthData.expires_in,
        tokenType: oauthData.token_type,
        userId: oauthData.user_id,
        sessionNonce: oauthData.session_nonce
      };
    }

    return inputCredentials;
  }

  async listApps(): Promise<THerokuApp[]> {
    const appConnection = this.connection as THerokuConnection;

    let authCredential = appConnection.credentials.authToken;
    if (
      appConnection.method === HerokuConnectionMethod.OAuth &&
      appConnection.credentials.refreshToken &&
      appConnection.credentials.expiresAt < new Date()
    ) {
      authCredential = await this.refreshAuthToken(appConnection.credentials.refreshToken);
    }

    const { data } = await request.get<THerokuApp[]>(`${IntegrationUrls.HEROKU_API_URL}/apps`, {
      headers: {
        Authorization: `Bearer ${authCredential}`,
        Accept: "application/vnd.heroku+json; version=3"
      }
    });

    if (!data) {
      throw new ExternalSystemError({
        message: "Failed to get apps: Response was empty"
      });
    }

    return data.map((res) => ({ name: res.name, id: res.id }));
  }

  private async exchangeOAuthCode(code: string): Promise<HerokuOAuthTokenResponse> {
    const { INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_SECRET } = await this.deps.instanceConfigService.getOverridableEnv();

    try {
      const response = await request.post<HerokuOAuthTokenResponse>(
        IntegrationUrls.HEROKU_TOKEN_URL,
        {
          grant_type: "authorization_code",
          code,
          client_secret: INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_SECRET
        },
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded"
          }
        }
      );

      if (!response.data) {
        throw new ExternalSystemError({
          message: "Failed to exchange OAuth code: Empty response"
        });
      }

      return response.data;
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          message: `Failed to exchange OAuth code: ${error.response?.data?.message || error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to exchange OAuth code"
      });
    }
  }
}
