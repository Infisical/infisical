import { AxiosError, AxiosRequestConfig, AxiosResponse } from "axios";
import https from "https";

/* eslint-disable no-case-declarations */
import { EntityNotFoundError, ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayProxyProtocol,
  getMissingGatewayMessage,
  TGatewayConnectionService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { getAppConnectionMethodName } from "../../models/app-connection-method-names";
import { AzureKeyVaultConnectionMethod } from "../../models/providers/azure-key-vault/azure-key-vault-connection-enums";
import {
  ExchangeCodeAzureKeyVaultResponse,
  TAzureKeyVaultConnectionCertificateCredentials,
  TAzureKeyVaultConnectionClientSecretCredentials,
  TAzureKeyVaultConnectionConfig,
  TAzureKeyVaultConnectionCredentials
} from "../../models/providers/azure-key-vault/azure-key-vault-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { AzureTokenClient, cachedManagedIdentityAccessToken, isAzureAccessTokenValid } from "../shared-azure/client";

export const azureKeyVaultConnectionOption = ({
  INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID
}: {
  INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID?: string;
}) => {
  return {
    name: "Azure Key Vault" as const,
    app: AppConnectionProvider.AzureKeyVault as const,
    methods: Object.values(AzureKeyVaultConnectionMethod) as [
      AzureKeyVaultConnectionMethod.OAuth,
      AzureKeyVaultConnectionMethod.ClientSecret,
      AzureKeyVaultConnectionMethod.Certificate,
      AzureKeyVaultConnectionMethod.ManagedIdentity
    ],
    oauthClientId: INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID
  };
};

export type TAzureKeyVaultClientDeps = {
  connectionAccessService: TRefreshedCredentialsWriter;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  instanceConfigService: TInstanceConfigService;
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

// Validating a connection's config needs no stored connection, so it never reads or writes cached credentials
type TAzureKeyVaultValidationDeps = Pick<TAzureKeyVaultClientDeps, "oidcIssuerService" | "instanceConfigService">;

type TAzureKeyVaultClientConnection = { id: string; gatewayId?: string | null; gatewayPoolId?: string | null };

/**
 * Talks to Microsoft Entra and the Key Vault data plane as one connection. The access token also serves Azure App
 * Configuration and Azure Client Secrets connections.
 */
export class AzureKeyVaultClient {
  constructor(connection: TAzureKeyVaultClientConnection, deps: TAzureKeyVaultClientDeps);

  constructor(connection: TAzureKeyVaultConnectionConfig, deps: TAzureKeyVaultValidationDeps);

  constructor(
    private readonly connection: TAzureKeyVaultClientConnection | TAzureKeyVaultConnectionConfig,
    private readonly deps: TAzureKeyVaultClientDeps | TAzureKeyVaultValidationDeps
  ) {}

  /**
   * Proxies an Azure Key Vault data-plane request through a gateway when the connection has one
   * configured, otherwise sends it directly. Mirrors `HcVaultClient.request`.
   *
   * Note: this is only for vault data-plane calls (e.g. https://<vault>.vault.azure.net), which can
   * sit behind an Azure Private Link. Azure AD token requests (login.microsoftonline.com) are public
   * and are not routed through the gateway.
   */
  async request<T>(requestConfig: AxiosRequestConfig): Promise<AxiosResponse<T>> {
    const { gatewayId: directGatewayId, gatewayPoolId } = this.connection as TAzureKeyVaultClientConnection;
    const { gatewayConnectionService, gatewayRoutingService } = this.deps as TAzureKeyVaultClientDeps;

    if (gatewayPoolId && !gatewayRoutingService) {
      throw new RuleViolationError({
        message: "Pool-backed connections require gatewayRoutingService at the call site"
      });
    }

    const gatewayId =
      gatewayPoolId && gatewayRoutingService
        ? await gatewayRoutingService.resolveEffectiveGatewayId({ gatewayId: directGatewayId, gatewayPoolId })
        : directGatewayId;

    const url = new URL(requestConfig.url as string);
    await blockLocalAndPrivateIpAddresses(url.toString(), Boolean(gatewayId));

    // If gateway isn't set up, don't proxy the request
    if (!gatewayId) {
      return safeRequest.request({ ...requestConfig, url: requestConfig.url as string });
    }

    if (!gatewayConnectionService) {
      throw new RuleViolationError({
        message: "Gateway-backed connections require gatewayConnectionService at the call site"
      });
    }

    const [targetHost] = await verifyHostInputValidity({ host: url.hostname, isGateway: true, isDynamicSecret: false });
    // port is empty string when using the protocol's default port (443 for https, 80 for http)
    // eslint-disable-next-line no-nested-ternary
    const targetPort = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;

    const gatewayConnectionDetailsV2 = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost,
      targetPort
    });

    // Falling through here would silently bypass the gateway this connection is pinned to.
    if (!gatewayConnectionDetailsV2) {
      throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });
    }

    return gatewayConnectionService.withProxy(
      async (proxyPort) => {
        const isHttps = url.protocol === "https:";

        url.host = `localhost:${proxyPort}`;

        const finalRequestConfig: AxiosRequestConfig = {
          ...requestConfig,
          url: url.toString(),
          headers: {
            ...requestConfig.headers,
            Host: targetHost
          },
          ...(isHttps && {
            httpsAgent: new https.Agent({
              ...getTlsServerNameOptions(targetHost)
            })
          })
        };

        try {
          return await request.request(finalRequestConfig);
        } catch (error) {
          if (error instanceof AxiosError) {
            logger.error(
              {
                error,
                message: error.message,
                data: (error.response as undefined | { data: unknown })?.data,
                url: url.toString()
              },
              "Error during Azure Key Vault gateway request:"
            );
          }
          throw error;
        }
      },
      {
        protocol: GatewayProxyProtocol.Tcp,
        ...gatewayConnectionDetailsV2
      }
    );
  }

  async getAccessToken() {
    const { id: connectionId } = this.connection as TAzureKeyVaultClientConnection;
    const { connectionAccessService, oidcIssuerService, instanceConfigService } = this.deps as TAzureKeyVaultClientDeps;

    const appConnection = await connectionAccessService.reveal(connectionId);

    if (!appConnection) {
      throw new EntityNotFoundError({ message: `Connection with ID '${connectionId}' not found` });
    }

    if (
      appConnection.app !== AppConnectionProvider.AzureKeyVault &&
      appConnection.app !== AppConnectionProvider.AzureAppConfiguration &&
      appConnection.app !== AppConnectionProvider.AzureClientSecrets
    ) {
      throw new RuleViolationError({ message: `Connection with ID '${connectionId}' is not a valid Azure connection` });
    }

    const currentTime = Date.now();

    switch (appConnection.method as string) {
      case AzureKeyVaultConnectionMethod.OAuth:
        const { INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID, INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_SECRET } =
          await instanceConfigService.getOverridableEnv();
        if (!INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID || !INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_SECRET) {
          throw new RuleViolationError({
            message: `Azure environment variables have not been configured`
          });
        }

        const oauthCredentials = appConnection.credentials as TAzureKeyVaultConnectionCredentials;

        const { data } = await new AzureTokenClient(
          oauthCredentials.tenantId
        ).refresh<ExchangeCodeAzureKeyVaultResponse>({
          refreshToken: oauthCredentials.refreshToken,
          scope: `openid offline_access https://vault.azure.net/.default`,
          clientId: INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID,
          clientSecret: INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_SECRET
        });

        const updatedOAuthCredentials = {
          ...oauthCredentials,
          accessToken: data.access_token,
          expiresAt: currentTime + data.expires_in * 1000,
          refreshToken: data.refresh_token
        };

        await connectionAccessService.saveRefreshedCredentials(appConnection.id, updatedOAuthCredentials);

        return {
          accessToken: data.access_token
        };

      case AzureKeyVaultConnectionMethod.ClientSecret:
        const clientSecretCredentials = appConnection.credentials as TAzureKeyVaultConnectionClientSecretCredentials;

        const { accessToken, expiresAt, clientId, clientSecret, tenantId } = clientSecretCredentials;

        if (isAzureAccessTokenValid({ accessToken, expiresAt })) {
          return { accessToken };
        }

        const { data: clientData } = await new AzureTokenClient(
          tenantId
        ).withClientSecret<ExchangeCodeAzureKeyVaultResponse>({
          scope: `https://vault.azure.net/.default`,
          clientId,
          clientSecret
        });

        const updatedClientCredentials = {
          ...clientSecretCredentials,
          accessToken: clientData.access_token,
          expiresAt: currentTime + clientData.expires_in * 1000
        };

        await connectionAccessService.saveRefreshedCredentials(appConnection.id, updatedClientCredentials);

        return { accessToken: clientData.access_token };

      case AzureKeyVaultConnectionMethod.Certificate:
        const certificateCredentials = appConnection.credentials as TAzureKeyVaultConnectionCertificateCredentials;

        const {
          accessToken: certAccessToken,
          expiresAt: certExpiresAt,
          clientId: certClientId,
          tenantId: certTenantId,
          certificateBody,
          privateKey
        } = certificateCredentials;

        if (isAzureAccessTokenValid({ accessToken: certAccessToken, expiresAt: certExpiresAt })) {
          return { accessToken: certAccessToken };
        }

        const { data: certificateData } = await new AzureTokenClient(
          certTenantId
        ).withCertificate<ExchangeCodeAzureKeyVaultResponse>({
          scope: `https://vault.azure.net/.default`,
          clientId: certClientId,
          privateKey,
          certificateBody
        });

        const updatedCertificateCredentials = {
          ...certificateCredentials,
          accessToken: certificateData.access_token,
          expiresAt: currentTime + certificateData.expires_in * 1000
        };

        await connectionAccessService.saveRefreshedCredentials(appConnection.id, updatedCertificateCredentials);

        return { accessToken: certificateData.access_token };

      case AzureKeyVaultConnectionMethod.ManagedIdentity:
        return {
          accessToken: await cachedManagedIdentityAccessToken(
            {
              appConnection,
              scope:
                appConnection.app === AppConnectionProvider.AzureAppConfiguration
                  ? "https://azconfig.io/.default"
                  : "https://vault.azure.net/.default"
            },
            { connectionAccessService, oidcIssuerService }
          )
        };

      default:
        throw new ExternalSystemError({
          message: `Unhandled Azure Key Vault connection method: ${appConnection.method as AzureKeyVaultConnectionMethod}`
        });
    }
  }

  async validateCredentials() {
    const config = this.connection as TAzureKeyVaultConnectionConfig;
    const { oidcIssuerService, instanceConfigService } = this.deps;
    const { credentials: inputCredentials, method, orgId, projectId, connection } = config;

    const { INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID, INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_SECRET } =
      await instanceConfigService.getOverridableEnv();
    const { SITE_URL } = getConfig();

    switch (method) {
      case AzureKeyVaultConnectionMethod.OAuth:
        if (!INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID || !INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_SECRET) {
          throw new ExternalSystemError({
            message: `Azure ${getAppConnectionMethodName(method)} environment variables have not been configured`
          });
        }

        let tokenResp: AxiosResponse<ExchangeCodeAzureKeyVaultResponse> | null = null;
        let tokenError: AxiosError | null = null;
        const oauthCredentials = inputCredentials as { code: string; tenantId?: string };
        try {
          tokenResp = await new AzureTokenClient(
            oauthCredentials.tenantId
          ).exchangeAuthorizationCode<ExchangeCodeAzureKeyVaultResponse>({
            code: oauthCredentials.code,
            scope: `openid offline_access https://vault.azure.net/.default`,
            clientId: INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID,
            clientSecret: INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_SECRET,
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
          tenantId: oauthCredentials.tenantId,
          accessToken: tokenResp.data.access_token,
          refreshToken: tokenResp.data.refresh_token,
          expiresAt: Date.now() + tokenResp.data.expires_in * 1000
        };

      case AzureKeyVaultConnectionMethod.ClientSecret:
        const { tenantId, clientId, clientSecret, clientSecretKeyId } = inputCredentials as {
          tenantId: string;
          clientId: string;
          clientSecret: string;
          clientSecretKeyId?: string;
        };

        try {
          const { data: clientData } = await new AzureTokenClient(
            tenantId
          ).withClientSecret<ExchangeCodeAzureKeyVaultResponse>({
            scope: `https://vault.azure.net/.default`,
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

      case AzureKeyVaultConnectionMethod.Certificate:
        const {
          tenantId: certTenantId,
          certificateBody,
          privateKey,
          clientId: certClientId
        } = inputCredentials as {
          tenantId: string;
          certificateBody: string;
          privateKey: string;
          clientId: string;
        };

        try {
          const { data: certificateData } = await new AzureTokenClient(
            certTenantId
          ).withCertificate<ExchangeCodeAzureKeyVaultResponse>({
            scope: `https://vault.azure.net/.default`,
            clientId: certClientId,
            privateKey,
            certificateBody
          });

          return {
            tenantId: certTenantId,
            clientId: certClientId,
            certificateBody,
            privateKey,
            accessToken: certificateData.access_token,
            expiresAt: Date.now() + certificateData.expires_in * 1000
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
            throw new ExternalSystemError({
              message: "Failed to get access token"
            });
          }
        }

      case AzureKeyVaultConnectionMethod.ManagedIdentity:
        const { tenantId: managedIdentityTenantId, clientId: managedIdentityClientId } = inputCredentials as {
          tenantId: string;
          clientId: string;
        };

        // A new connection has no ID yet, so Azure cannot trust its subject. Verifying it after create runs the
        // exchange once the customer has added the federated credential.
        if (!connection) return { tenantId: managedIdentityTenantId, clientId: managedIdentityClientId };

        try {
          const managedIdentityToken = await new AzureTokenClient(managedIdentityTenantId).withManagedIdentity(
            {
              appConnection: { ...connection, orgId, projectId },
              clientId: managedIdentityClientId,
              scope: "https://vault.azure.net/.default"
            },
            oidcIssuerService
          );

          return { tenantId: managedIdentityTenantId, clientId: managedIdentityClientId, ...managedIdentityToken };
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

      default:
        throw new ExternalSystemError({
          message: `Unhandled Azure Key Vault connection method: ${method as AzureKeyVaultConnectionMethod}`
        });
    }
  }
}
