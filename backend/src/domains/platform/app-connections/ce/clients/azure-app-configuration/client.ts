import { AxiosError, AxiosResponse } from "axios";

/* eslint-disable no-case-declarations */
import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { getAppConnectionMethodName } from "../../models/app-connection-method-names";
import { AzureAppConfigurationConnectionMethod } from "../../models/providers/azure-app-configuration/azure-app-configuration-connection-enums";
import {
  ExchangeCodeAzureAppConfigurationResponse,
  TAzureAppConfigurationConnectionConfig
} from "../../models/providers/azure-app-configuration/azure-app-configuration-connection-types";
import { AzureTokenClient } from "../shared-azure/client";

export const azureAppConfigurationConnectionOption = ({
  INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID
}: {
  INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID?: string;
}) => {
  return {
    name: "Azure App Configuration" as const,
    app: AppConnectionProvider.AzureAppConfiguration as const,
    methods: Object.values(AzureAppConfigurationConnectionMethod) as [
      AzureAppConfigurationConnectionMethod.OAuth,
      AzureAppConfigurationConnectionMethod.ClientSecret,
      AzureAppConfigurationConnectionMethod.ManagedIdentity
    ],
    oauthClientId: INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID
  };
};

/** Checks Azure App Configuration connection credentials against Microsoft Entra. */
export class AzureAppConfigurationClient {
  constructor(
    private readonly config: TAzureAppConfigurationConnectionConfig,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">
  ) {}

  async validateCredentials() {
    const { config, instanceConfigService, oidcIssuerService } = this;
    const { credentials: inputCredentials, method, orgId, projectId, connection } = config;

    const {
      INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID,
      INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_SECRET
    } = await instanceConfigService.getOverridableEnv();
    const { SITE_URL } = getConfig();

    switch (method) {
      case AzureAppConfigurationConnectionMethod.OAuth:
        if (
          !INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID ||
          !INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_SECRET
        ) {
          throw new ExternalSystemError({
            message: `Azure ${getAppConnectionMethodName(method)} environment variables have not been configured`
          });
        }

        let tokenResp: AxiosResponse<ExchangeCodeAzureAppConfigurationResponse> | null = null;
        let tokenError: AxiosError | null = null;
        const oauthCredentials = inputCredentials as { code: string; tenantId?: string };
        try {
          tokenResp = await new AzureTokenClient(
            oauthCredentials.tenantId
          ).exchangeAuthorizationCode<ExchangeCodeAzureAppConfigurationResponse>({
            code: oauthCredentials.code,
            scope: `openid offline_access https://azconfig.io/.default`,
            clientId: INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID,
            clientSecret: INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_SECRET,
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

      case AzureAppConfigurationConnectionMethod.ClientSecret:
        const { tenantId, clientId, clientSecret, clientSecretKeyId } = inputCredentials as {
          tenantId: string;
          clientId: string;
          clientSecret: string;
          clientSecretKeyId?: string;
        };

        try {
          const { data: clientData } = await new AzureTokenClient(
            tenantId
          ).withClientSecret<ExchangeCodeAzureAppConfigurationResponse>({
            scope: `https://azconfig.io/.default`,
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

      case AzureAppConfigurationConnectionMethod.ManagedIdentity:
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
              scope: "https://azconfig.io/.default"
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
          message: `Unhandled Azure App Configuration connection method: ${method as AzureAppConfigurationConnectionMethod}`
        });
    }
  }
}
