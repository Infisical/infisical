import { AxiosError, AxiosResponse } from "axios";

/* eslint-disable no-case-declarations */
import { EntityNotFoundError, ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { getAppConnectionMethodName } from "../../models/app-connection-method-names";
import { AzureDevOpsConnectionMethod } from "../../models/providers/azure-devops/azure-devops-enums";
import {
  ExchangeCodeAzureDevOpsResponse,
  TAzureDevOpsConnectionClientSecretCredentials,
  TAzureDevOpsConnection,
  TAzureDevOpsConnectionConfig,
  TAzureDevOpsConnectionCredentials
} from "../../models/providers/azure-devops/azure-devops-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { AzureTokenClient, cachedManagedIdentityAccessToken, isAzureAccessTokenValid } from "../shared-azure/client";

type TAzureDevOpsProject = {
  id: string;
  name: string;
  description?: string;
  url?: string;
  state?: string;
  visibility?: string;
  lastUpdateTime?: string;
  revision?: number;
  abbreviation?: string;
  defaultTeamImageUrl?: string;
};

type TAzureDevOpsProjectsResponse = {
  count: number;
  value: TAzureDevOpsProject[];
};

export type TAzureDevOpsClientDeps = {
  connectionAccessService: TRefreshedCredentialsWriter;
  instanceConfigService: TInstanceConfigService;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
};

// Validating a connection's config needs no stored connection, so it never reads or writes cached credentials
type TAzureDevOpsValidationDeps = Pick<TAzureDevOpsClientDeps, "instanceConfigService" | "oidcIssuerService">;

const getAuthHeaders = (appConnection: TAzureDevOpsConnection, accessToken: string) => {
  switch (appConnection.method) {
    case AzureDevOpsConnectionMethod.OAuth:
      return {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json"
      };
    case AzureDevOpsConnectionMethod.AccessToken:
      // For access token, create Basic auth header
      const basicAuthToken = Buffer.from(`user:${accessToken}`).toString("base64");
      return {
        Authorization: `Basic ${basicAuthToken}`,
        Accept: "application/json"
      };
    case AzureDevOpsConnectionMethod.ClientSecret:
    case AzureDevOpsConnectionMethod.ManagedIdentity:
      return {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json"
      };
    default:
      throw new RuleViolationError({ message: "Unsupported connection method" });
  }
};

export const azureDevOpsConnectionOption = ({
  INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID
}: {
  INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID?: string;
}) => {
  return {
    name: "Azure DevOps" as const,
    app: AppConnectionProvider.AzureDevOps as const,
    methods: Object.values(AzureDevOpsConnectionMethod) as [
      AzureDevOpsConnectionMethod.OAuth,
      AzureDevOpsConnectionMethod.AccessToken,
      AzureDevOpsConnectionMethod.ClientSecret,
      AzureDevOpsConnectionMethod.ManagedIdentity
    ],
    oauthClientId: INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID
  };
};

/** Talks to Microsoft Entra and Azure DevOps as one Azure DevOps connection. */
export class AzureDevOpsClient {
  constructor(connection: { id: string }, deps: TAzureDevOpsClientDeps);

  constructor(connection: TAzureDevOpsConnectionConfig, deps: TAzureDevOpsValidationDeps);

  constructor(
    private readonly connection: { id: string } | TAzureDevOpsConnectionConfig,
    private readonly deps: TAzureDevOpsClientDeps | TAzureDevOpsValidationDeps
  ) {}

  async getAccessToken() {
    const { id: connectionId } = this.connection as { id: string };
    const { connectionAccessService, instanceConfigService, oidcIssuerService } = this.deps as TAzureDevOpsClientDeps;

    const appConnection = await connectionAccessService.reveal(connectionId);

    if (!appConnection) {
      throw new EntityNotFoundError({ message: `Connection with ID '${connectionId}' not found` });
    }

    if (appConnection.app !== AppConnectionProvider.AzureDevOps) {
      throw new RuleViolationError({
        message: `Connection with ID '${connectionId}' is not an Azure DevOps connection`
      });
    }

    const currentTime = Date.now();

    // Handle different connection methods
    switch (appConnection.method as string) {
      case AzureDevOpsConnectionMethod.OAuth:
        const { INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID, INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_SECRET } =
          await instanceConfigService.getOverridableEnv();
        if (!INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID || !INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_SECRET) {
          throw new RuleViolationError({
            message: `Azure environment variables have not been configured`
          });
        }

        const oauthCredentials = appConnection.credentials as TAzureDevOpsConnectionCredentials;

        if (!("refreshToken" in oauthCredentials)) {
          throw new RuleViolationError({ message: "Invalid OAuth credentials" });
        }

        const { refreshToken, tenantId } = oauthCredentials;

        const { data } = await new AzureTokenClient(tenantId).refresh<ExchangeCodeAzureDevOpsResponse>({
          refreshToken,
          scope: `https://app.vssps.visualstudio.com/.default`,
          clientId: INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID,
          clientSecret: INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_SECRET
        });

        const updatedOAuthCredentials = {
          ...oauthCredentials,
          accessToken: data.access_token,
          expiresAt: currentTime + data.expires_in * 1000,
          refreshToken: data.refresh_token
        };

        await connectionAccessService.saveRefreshedCredentials(appConnection.id, updatedOAuthCredentials);

        return data.access_token;

      case AzureDevOpsConnectionMethod.AccessToken:
        const accessTokenCredentials = appConnection.credentials as { accessToken: string };

        if (!("accessToken" in accessTokenCredentials)) {
          throw new RuleViolationError({ message: "Invalid API token credentials" });
        }
        // For access token, return the basic auth token directly
        return accessTokenCredentials.accessToken;

      case AzureDevOpsConnectionMethod.ClientSecret:
        const clientSecretCredentials = appConnection.credentials as TAzureDevOpsConnectionClientSecretCredentials;

        const { accessToken, expiresAt, clientId, clientSecret, tenantId: clientTenantId } = clientSecretCredentials;

        if (isAzureAccessTokenValid({ accessToken, expiresAt })) {
          return accessToken;
        }

        const { data: clientData } = await new AzureTokenClient(
          clientTenantId
        ).withClientSecret<ExchangeCodeAzureDevOpsResponse>({
          scope: `https://app.vssps.visualstudio.com/.default`,
          clientId,
          clientSecret
        });

        const updatedClientCredentials = {
          ...clientSecretCredentials,
          accessToken: clientData.access_token,
          expiresAt: currentTime + clientData.expires_in * 1000
        };

        await connectionAccessService.saveRefreshedCredentials(appConnection.id, updatedClientCredentials);

        return clientData.access_token;

      case AzureDevOpsConnectionMethod.ManagedIdentity:
        return cachedManagedIdentityAccessToken(
          { appConnection, scope: "https://app.vssps.visualstudio.com/.default" },
          { connectionAccessService, oidcIssuerService }
        );

      default:
        throw new RuleViolationError({ message: `Unsupported connection method` });
    }
  }

  async listProjects(): Promise<TAzureDevOpsProject[]> {
    const appConnection = this.connection as TAzureDevOpsConnection;
    const accessToken = await this.getAccessToken();

    // Both OAuth and access Token methods use organization name from credentials
    const credentials = appConnection.credentials as { orgName: string };
    const { orgName } = credentials;

    // Use the standard Azure DevOps Projects API endpoint
    // This endpoint returns only projects that the authenticated user has access to
    const devOpsEndpoint = `${IntegrationUrls.AZURE_DEVOPS_API_URL}/${encodeURIComponent(orgName)}/_apis/projects?api-version=7.1`;
    try {
      const { data } = await request.get<TAzureDevOpsProjectsResponse>(devOpsEndpoint, {
        headers: getAuthHeaders(appConnection, accessToken)
      });

      return data.value || [];
    } catch (error) {
      if (error instanceof AxiosError) {
        // Provide more specific error messages based on the response
        if (error?.response?.status === 401) {
          throw new Error(
            `Authentication failed for Azure DevOps organization: ${orgName}. Please check your credentials and ensure the token has the required scopes (vso.project or vso.profile).`
          );
        } else if (error?.response?.status === 403) {
          throw new Error(
            `Access denied to Azure DevOps organization: ${orgName}. Please ensure the user has access to the organization.`
          );
        } else if (error?.response?.status === 404) {
          throw new Error(`Azure DevOps organization not found: ${orgName}. Please verify the organization name.`);
        }
      }
      throw error;
    }
  }

  async validateCredentials() {
    const config = this.connection as TAzureDevOpsConnectionConfig;
    const { instanceConfigService, oidcIssuerService } = this.deps;
    const { credentials: inputCredentials, method, orgId, projectId, connection } = config;

    const { INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID, INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_SECRET } =
      await instanceConfigService.getOverridableEnv();
    const { SITE_URL } = getConfig();

    switch (method) {
      case AzureDevOpsConnectionMethod.OAuth:
        if (!SITE_URL) {
          throw new ExternalSystemError({ message: "SITE_URL env var is required to complete Azure OAuth flow" });
        }

        if (!INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID || !INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_SECRET) {
          throw new ExternalSystemError({
            message: `Azure ${getAppConnectionMethodName(method)} environment variables have not been configured`
          });
        }

        let tokenResp: AxiosResponse<ExchangeCodeAzureDevOpsResponse> | null = null;
        let tokenError: AxiosError | null = null;

        try {
          const oauthCredentials = inputCredentials as { code: string; tenantId: string; orgName: string };
          tokenResp = await new AzureTokenClient(
            oauthCredentials.tenantId
          ).exchangeAuthorizationCode<ExchangeCodeAzureDevOpsResponse>({
            code: oauthCredentials.code,
            scope: `https://app.vssps.visualstudio.com/.default`,
            clientId: INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID,
            clientSecret: INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_SECRET,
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

        const oauthCredentials = inputCredentials as { code: string; tenantId: string; orgName: string };
        return {
          tenantId: oauthCredentials.tenantId,
          orgName: oauthCredentials.orgName,
          accessToken: tokenResp.data.access_token,
          refreshToken: tokenResp.data.refresh_token,
          expiresAt: Date.now() + tokenResp.data.expires_in * 1000
        };

      case AzureDevOpsConnectionMethod.AccessToken:
        const accessTokenCredentials = inputCredentials as { accessToken: string; orgName?: string };

        try {
          if (accessTokenCredentials.orgName) {
            // Validate against specific organization
            const response = await request.get(
              `${IntegrationUrls.AZURE_DEVOPS_API_URL}/${encodeURIComponent(accessTokenCredentials.orgName)}/_apis/projects?api-version=7.2-preview.2&$top=1`,
              {
                headers: {
                  Authorization: `Basic ${Buffer.from(`:${accessTokenCredentials.accessToken}`).toString("base64")}`
                }
              }
            );

            if (response.status !== 200) {
              throw new RuleViolationError({
                message: `Failed to validate connection: ${response.status}`
              });
            }

            return {
              accessToken: accessTokenCredentials.accessToken,
              orgName: accessTokenCredentials.orgName
            };
          }
          // Validate via profile and discover organizations
          const profileResponse = await request.get<{ displayName: string }>(
            `https://app.vssps.visualstudio.com/_apis/profile/profiles/me?api-version=7.1`,
            {
              headers: {
                Authorization: `Basic ${Buffer.from(`:${accessTokenCredentials.accessToken}`).toString("base64")}`
              }
            }
          );

          let organizations: Array<{ accountId: string; accountName: string; accountUri: string }> = [];
          try {
            const orgsResponse = await request.get<{
              value: Array<{ accountId: string; accountName: string; accountUri: string }>;
            }>(`https://app.vssps.visualstudio.com/_apis/accounts?api-version=7.1`, {
              headers: {
                Authorization: `Basic ${Buffer.from(`:${accessTokenCredentials.accessToken}`).toString("base64")}`
              }
            });
            organizations = orgsResponse.data.value || [];
          } catch (orgError) {
            logger.warn(orgError, "Could not fetch organizations automatically:");
          }

          return {
            accessToken: accessTokenCredentials.accessToken,
            userDisplayName: profileResponse.data.displayName,
            organizations: organizations.map((org) => ({
              accountId: org.accountId,
              accountName: org.accountName,
              accountUri: org.accountUri
            }))
          };
        } catch (error) {
          if (error instanceof AxiosError) {
            const errorMessage = accessTokenCredentials.orgName
              ? // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
                `Failed to validate access token for organization '${accessTokenCredentials.orgName}': ${error.response?.data?.message || error.message}`
              : `Invalid Azure DevOps Personal Access Token: ${error.response?.status === 401 ? "Token is invalid or expired" : error.message}`;

            throw new RuleViolationError({ message: errorMessage });
          }
          throw new RuleViolationError({
            message: `Unable to validate Azure DevOps token`
          });
        }

      case AzureDevOpsConnectionMethod.ClientSecret:
        const { tenantId, clientId, clientSecret, orgName, clientSecretKeyId } = inputCredentials as {
          tenantId: string;
          clientId: string;
          clientSecret: string;
          orgName: string;
          clientSecretKeyId?: string;
        };

        try {
          // First, get the access token using client credentials flow
          const { data: clientData } = await new AzureTokenClient(
            tenantId
          ).withClientSecret<ExchangeCodeAzureDevOpsResponse>({
            scope: `https://app.vssps.visualstudio.com/.default`,
            clientId,
            clientSecret
          });

          // Validate access to the specific organization
          const response = await request.get(
            `${IntegrationUrls.AZURE_DEVOPS_API_URL}/${encodeURIComponent(orgName)}/_apis/projects?api-version=7.2-preview.2&$top=1`,
            {
              headers: {
                Authorization: `Bearer ${clientData.access_token}`
              }
            }
          );

          if (response.status !== 200) {
            throw new RuleViolationError({
              message: `Failed to validate connection to organization '${orgName}': ${response.status}`
            });
          }

          return {
            tenantId,
            clientId,
            clientSecret,
            orgName,
            clientSecretKeyId,
            accessToken: clientData.access_token,
            expiresAt: Date.now() + clientData.expires_in * 1000
          };
        } catch (e: unknown) {
          if (e instanceof AxiosError) {
            throw new RuleViolationError({
              message: `Failed to authenticate with Azure DevOps using client credentials: ${
                (e?.response?.data as { error_description?: string })?.error_description || e.message
              }`
            });
          } else {
            throw new ExternalSystemError({
              message: "Failed to validate Azure DevOps client credentials"
            });
          }
        }

      case AzureDevOpsConnectionMethod.ManagedIdentity:
        const {
          tenantId: managedIdentityTenantId,
          clientId: managedIdentityClientId,
          orgName: managedIdentityOrgName
        } = inputCredentials as { tenantId: string; clientId: string; orgName: string };

        // A new connection has no ID yet, so Azure cannot trust its subject. Verifying it after create runs the
        // exchange once the customer has added the federated credential.
        if (!connection) {
          return {
            tenantId: managedIdentityTenantId,
            clientId: managedIdentityClientId,
            orgName: managedIdentityOrgName
          };
        }

        try {
          const managedIdentityToken = await new AzureTokenClient(managedIdentityTenantId).withManagedIdentity(
            {
              appConnection: { ...connection, orgId, projectId },
              clientId: managedIdentityClientId,
              scope: "https://app.vssps.visualstudio.com/.default"
            },
            oidcIssuerService
          );

          await request.get(
            `${IntegrationUrls.AZURE_DEVOPS_API_URL}/${encodeURIComponent(managedIdentityOrgName)}/_apis/projects?api-version=7.2-preview.2&$top=1`,
            {
              headers: {
                Authorization: `Bearer ${managedIdentityToken.accessToken}`
              }
            }
          );

          return {
            tenantId: managedIdentityTenantId,
            clientId: managedIdentityClientId,
            orgName: managedIdentityOrgName,
            ...managedIdentityToken
          };
        } catch (e: unknown) {
          if (e instanceof AxiosError) {
            throw new RuleViolationError({
              message: `Failed to authenticate with Azure DevOps using the managed identity: ${
                (e?.response?.data as { error_description?: string })?.error_description || e.message
              }`
            });
          }
          throw e;
        }

      default:
        throw new ExternalSystemError({
          message: `Unhandled Azure DevOps connection method: ${method as AzureDevOpsConnectionMethod}`
        });
    }
  }
}
