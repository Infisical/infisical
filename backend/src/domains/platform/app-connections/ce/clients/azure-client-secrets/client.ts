import { AxiosError, AxiosResponse } from "axios";

/* eslint-disable no-case-declarations */
import { EntityNotFoundError, ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { getAppConnectionMethodName } from "../../models/app-connection-method-names";
import { AzureClientSecretsConnectionMethod } from "../../models/providers/azure-client-secrets/azure-client-secrets-connection-enums";
import {
  ExchangeCodeAzureClientSecretsResponse,
  TAzureClientSecretsConnectionCertificateCredentials,
  TAzureClientSecretsConnectionClientSecretCredentials,
  TAzureClientSecretsConnectionConfig,
  TAzureClientSecretsConnectionCredentials,
  TAzureClientSecretsListRegisteredAppsResponse,
  TAzureClientSecretsRegisteredApp
} from "../../models/providers/azure-client-secrets/azure-client-secrets-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { AzureTokenClient, cachedManagedIdentityAccessToken, isAzureAccessTokenValid } from "../shared-azure/client";
import { generateClientAssertion } from "../shared-azure/client-assertion";

export type TAzureClientSecretsClientDeps = {
  connectionAccessService: TRefreshedCredentialsWriter;
  instanceConfigService: TInstanceConfigService;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
};

// Validating a connection's config needs no stored connection, so it never reads or writes cached credentials
type TAzureClientSecretsValidationDeps = Pick<
  TAzureClientSecretsClientDeps,
  "instanceConfigService" | "oidcIssuerService"
>;

export const azureClientSecretsConnectionOption = ({
  INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID
}: {
  INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID?: string;
}) => {
  return {
    name: "Azure Client Secrets" as const,
    app: AppConnectionProvider.AzureClientSecrets as const,
    methods: Object.values(AzureClientSecretsConnectionMethod) as [
      AzureClientSecretsConnectionMethod.OAuth,
      AzureClientSecretsConnectionMethod.ClientSecret,
      AzureClientSecretsConnectionMethod.Certificate,
      AzureClientSecretsConnectionMethod.ManagedIdentity
    ],
    oauthClientId: INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID
  };
};

/** Talks to Microsoft Entra and Graph as one Azure Client Secrets connection. */
export class AzureClientSecretsClient {
  constructor(connection: { id: string }, deps: TAzureClientSecretsClientDeps);

  constructor(connection: TAzureClientSecretsConnectionConfig, deps: TAzureClientSecretsValidationDeps);

  constructor(
    private readonly connection: { id: string } | TAzureClientSecretsConnectionConfig,
    private readonly deps: TAzureClientSecretsClientDeps | TAzureClientSecretsValidationDeps
  ) {}

  async getAccessToken() {
    const { id: connectionId } = this.connection as { id: string };
    const { connectionAccessService, instanceConfigService, oidcIssuerService } = this
      .deps as TAzureClientSecretsClientDeps;

    const appConnection = await connectionAccessService.reveal(connectionId);

    if (!appConnection) {
      throw new EntityNotFoundError({ message: `Connection with ID '${connectionId}' not found` });
    }

    if (appConnection.app !== AppConnectionProvider.AzureClientSecrets) {
      throw new RuleViolationError({
        message: `Connection with ID '${connectionId}' is not an Azure Client Secrets connection`
      });
    }

    const credentials = appConnection.credentials as TAzureClientSecretsConnectionCredentials;

    const { refreshToken } = credentials;
    const currentTime = Date.now();
    switch (appConnection.method as string) {
      case AzureClientSecretsConnectionMethod.OAuth: {
        const {
          INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID,
          INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_SECRET
        } = await instanceConfigService.getOverridableEnv();
        if (
          !INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID ||
          !INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_SECRET
        ) {
          throw new RuleViolationError({
            message: `Azure OAuth environment variables have not been configured`
          });
        }
        const { data } = await new AzureTokenClient(
          credentials.tenantId
        ).refresh<ExchangeCodeAzureClientSecretsResponse>({
          refreshToken,
          scope: `openid offline_access https://graph.microsoft.com/.default`,
          clientId: INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID,
          clientSecret: INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_SECRET
        });

        const updatedCredentials = {
          ...credentials,
          accessToken: data.access_token,
          expiresAt: currentTime + data.expires_in * 1000,
          refreshToken: data.refresh_token
        };

        await connectionAccessService.saveRefreshedCredentials(appConnection.id, updatedCredentials);

        return data.access_token;
      }
      case AzureClientSecretsConnectionMethod.ClientSecret: {
        const accessTokenCredentials =
          appConnection.credentials as TAzureClientSecretsConnectionClientSecretCredentials;
        const { accessToken, expiresAt, clientId, clientSecret, tenantId } = accessTokenCredentials;
        if (isAzureAccessTokenValid({ accessToken, expiresAt })) {
          return accessToken;
        }

        const { data: clientData } = await new AzureTokenClient(
          tenantId
        ).withClientSecret<ExchangeCodeAzureClientSecretsResponse>({
          scope: `https://graph.microsoft.com/.default`,
          clientId,
          clientSecret
        });

        const updatedClientCredentials = {
          ...accessTokenCredentials,
          accessToken: clientData.access_token,
          expiresAt: currentTime + clientData.expires_in * 1000
        };

        await connectionAccessService.saveRefreshedCredentials(appConnection.id, updatedClientCredentials);

        return clientData.access_token;
      }

      case AzureClientSecretsConnectionMethod.Certificate: {
        const accessTokenCredentials = appConnection.credentials as TAzureClientSecretsConnectionCertificateCredentials;
        const { accessToken, expiresAt, clientId, tenantId, certificateBody, privateKey } = accessTokenCredentials;
        if (isAzureAccessTokenValid({ accessToken, expiresAt })) {
          return accessToken;
        }

        const { data: clientData } = await new AzureTokenClient(
          tenantId
        ).withCertificate<ExchangeCodeAzureClientSecretsResponse>({
          scope: `https://graph.microsoft.com/.default`,
          clientId,
          privateKey,
          certificateBody
        });

        const updatedClientCredentials = {
          ...accessTokenCredentials,
          accessToken: clientData.access_token,
          expiresAt: currentTime + clientData.expires_in * 1000
        };

        await connectionAccessService.saveRefreshedCredentials(appConnection.id, updatedClientCredentials);

        return clientData.access_token;
      }

      case AzureClientSecretsConnectionMethod.ManagedIdentity:
        return cachedManagedIdentityAccessToken(
          { appConnection, scope: "https://graph.microsoft.com/.default" },
          { connectionAccessService, oidcIssuerService }
        );

      default:
        throw new ExternalSystemError({
          message: `Unhandled Azure connection method: ${appConnection.method as AzureClientSecretsConnectionMethod}`
        });
    }
  }

  async listRegisteredApps() {
    const accessToken = await this.getAccessToken();

    const graphEndpoint = `https://graph.microsoft.com/v1.0/applications`;

    const apps: TAzureClientSecretsRegisteredApp[] = [];
    let nextLink = graphEndpoint;

    while (nextLink) {
      // eslint-disable-next-line no-await-in-loop
      const { data: appsPage } = await request.get<TAzureClientSecretsListRegisteredAppsResponse>(nextLink, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json"
        }
      });

      apps.push(...appsPage.value);
      nextLink = appsPage["@odata.nextLink"] || "";
    }

    return apps;
  }

  async validateCredentials() {
    const config = this.connection as TAzureClientSecretsConnectionConfig;
    const { instanceConfigService, oidcIssuerService } = this.deps;
    const { credentials: inputCredentials, method, orgId, projectId, connection } = config;

    const { INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID, INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_SECRET } =
      await instanceConfigService.getOverridableEnv();
    const { SITE_URL } = getConfig();

    switch (method) {
      case AzureClientSecretsConnectionMethod.OAuth: {
        if (!SITE_URL) {
          throw new ExternalSystemError({ message: "SITE_URL env var is required to complete Azure OAuth flow" });
        }

        if (
          !INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID ||
          !INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_SECRET
        ) {
          throw new ExternalSystemError({
            message: `Azure ${getAppConnectionMethodName(method)} environment variables have not been configured`
          });
        }

        let tokenResp: AxiosResponse<ExchangeCodeAzureClientSecretsResponse> | null = null;
        let tokenError: AxiosError | null = null;

        try {
          tokenResp = await new AzureTokenClient(
            inputCredentials.tenantId
          ).exchangeAuthorizationCode<ExchangeCodeAzureClientSecretsResponse>({
            code: inputCredentials.code,
            scope: `openid offline_access https://graph.microsoft.com/.default`,
            clientId: INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID,
            clientSecret: INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_SECRET,
            redirectUri: `${SITE_URL}/organization/app-connections/azure/oauth/callback`
          });
        } catch (e: unknown) {
          if (e instanceof AxiosError) {
            tokenError = e;
          } else {
            throw new RuleViolationError({
              message: "Unable to validate connection: verify credentials"
            });
          }
        }

        if (tokenError) {
          if (tokenError instanceof AxiosError) {
            throw new RuleViolationError({
              message: `Failed to get access token: ${
                (tokenError?.response?.data as { error_description?: string })?.error_description || "Unknown error"
              }`
            });
          } else {
            throw new ExternalSystemError({
              message: "Failed to get access token"
            });
          }
        }

        if (!tokenResp) {
          throw new ExternalSystemError({
            message: `Failed to get access token: Token was empty with no error`
          });
        }

        return {
          tenantId: inputCredentials.tenantId,
          accessToken: tokenResp.data.access_token,
          refreshToken: tokenResp.data.refresh_token,
          expiresAt: Date.now() + tokenResp.data.expires_in * 1000
        };
      }

      case AzureClientSecretsConnectionMethod.ClientSecret: {
        const { tenantId, clientId, clientSecret, clientSecretKeyId } = inputCredentials;
        try {
          const { data: clientData } = await new AzureTokenClient(
            tenantId
          ).withClientSecret<ExchangeCodeAzureClientSecretsResponse>({
            scope: `https://graph.microsoft.com/.default`,
            clientId,
            clientSecret
          });

          return {
            tenantId,
            accessToken: clientData.access_token,
            expiresAt: Date.now() + clientData.expires_in * 1000,
            clientId,
            clientSecret,
            clientSecretKeyId
          };
        } catch (e: unknown) {
          if (e instanceof AxiosError) {
            throw new RuleViolationError({
              message: `Failed to get access token: ${
                (e?.response?.data as { error_description?: string })?.error_description || "Unknown error"
              }`
            });
          } else {
            throw new ExternalSystemError({
              message: "Failed to get access token"
            });
          }
        }
      }
      case AzureClientSecretsConnectionMethod.Certificate: {
        const { tenantId, certificateBody, privateKey, clientId } = inputCredentials;
        try {
          const clientAssertion = generateClientAssertion(clientId, tenantId, privateKey, certificateBody);

          const tokenEndpoint = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;

          const params = new URLSearchParams({
            client_id: clientId,
            client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
            client_assertion: clientAssertion,
            scope: "https://graph.microsoft.com/.default",
            grant_type: "client_credentials"
          });

          const response = await request.post<ExchangeCodeAzureClientSecretsResponse>(
            tokenEndpoint,
            params.toString(),
            {
              headers: {
                "Content-Type": "application/x-www-form-urlencoded"
              }
            }
          );

          return {
            tenantId,
            clientId,
            certificateBody,
            privateKey,
            accessToken: response.data.access_token,
            expiresAt: Date.now() + response.data.expires_in * 1000
          };
        } catch (e: unknown) {
          if (e instanceof AxiosError) {
            throw new RuleViolationError({
              message: `Failed to get access token: ${
                (e?.response?.data as { error_description?: string })?.error_description || "Unknown error"
              }`
            });
          } else if (isBadRequestError(e)) {
            throw e;
          } else {
            logger.error(
              e,
              "validateAzureClientSecretsConnectionCredentials: Failed to get access token using certificate authentication"
            );
            throw new ExternalSystemError({
              message: "Failed to get access token"
            });
          }
        }
      }

      case AzureClientSecretsConnectionMethod.ManagedIdentity: {
        const { tenantId, clientId } = inputCredentials;

        // A new connection has no ID yet, so Azure cannot trust its subject. Verifying it after create runs the
        // exchange once the customer has added the federated credential.
        if (!connection) return { tenantId, clientId };

        try {
          const managedIdentityToken = await new AzureTokenClient(tenantId).withManagedIdentity(
            {
              appConnection: { ...connection, orgId, projectId },
              clientId,
              scope: "https://graph.microsoft.com/.default"
            },
            oidcIssuerService
          );

          return { tenantId, clientId, ...managedIdentityToken };
        } catch (e: unknown) {
          if (e instanceof AxiosError) {
            throw new RuleViolationError({
              message: `Failed to get access token: ${
                (e?.response?.data as { error_description?: string })?.error_description || "Unknown error"
              }`
            });
          }
          throw e;
        }
      }

      default:
        throw new ExternalSystemError({
          message: `Unhandled Azure connection method: ${method as AzureClientSecretsConnectionMethod}`
        });
    }
  }
}
