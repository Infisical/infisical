import { AxiosError, AxiosResponse } from "axios";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { encryptAppConnectionCredentials } from "../../models/app-connection-credential-cipher";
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

export const getHerokuConnectionListItem = ({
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

export const refreshHerokuToken = async (
  refreshToken: string,
  appId: string,
  orgId: string,
  projectId: string | null | undefined,
  connectionAccessService: TRefreshedCredentialsWriter,
  kmsDataKeyService: TKmsDataKeyService,
  instanceConfigService: TInstanceConfigService
): Promise<string> => {
  const { INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_SECRET } = await instanceConfigService.getOverridableEnv();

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

  const encryptedCredentials = await encryptAppConnectionCredentials({
    credentials: {
      refreshToken,
      authToken: data.access_token,
      expiresAt: new Date(Date.now() + data.expires_in * 1000 - 60000)
    },
    orgId,
    kmsDataKeyService,
    projectId
  });

  await connectionAccessService.saveRefreshedCredentials(appId, encryptedCredentials);

  return data.access_token;
};

export const exchangeHerokuOAuthCode = async (
  code: string,
  instanceConfigService: TInstanceConfigService
): Promise<HerokuOAuthTokenResponse> => {
  const { INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_SECRET } = await instanceConfigService.getOverridableEnv();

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
};

export const validateHerokuConnectionCredentials = async (
  config: THerokuConnectionConfig,
  instanceConfigService: TInstanceConfigService
) => {
  const { credentials: inputCredentials, method } = config;

  let authToken: string;
  let oauthData: HerokuOAuthTokenResponse | null = null;

  if (method === HerokuConnectionMethod.OAuth && "code" in inputCredentials) {
    oauthData = await exchangeHerokuOAuthCode(inputCredentials.code, instanceConfigService);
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
};

export const listHerokuApps = async ({
  appConnection,
  connectionAccessService,
  kmsDataKeyService,
  instanceConfigService
}: {
  appConnection: THerokuConnection;
  connectionAccessService: TRefreshedCredentialsWriter;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
}): Promise<THerokuApp[]> => {
  let authCredential = appConnection.credentials.authToken;
  if (
    appConnection.method === HerokuConnectionMethod.OAuth &&
    appConnection.credentials.refreshToken &&
    appConnection.credentials.expiresAt < new Date()
  ) {
    authCredential = await refreshHerokuToken(
      appConnection.credentials.refreshToken,
      appConnection.id,
      appConnection.orgId,
      appConnection.projectId,
      connectionAccessService,
      kmsDataKeyService,
      instanceConfigService
    );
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
};
