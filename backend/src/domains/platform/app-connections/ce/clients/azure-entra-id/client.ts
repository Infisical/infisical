import { AxiosError } from "axios";
import RE2 from "re2";

import { EntityNotFoundError, ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { AzureEntraIdConnectionMethod } from "../../models/providers/azure-entra-id/azure-entra-id-connection-enums";
import {
  ExchangeCodeAzureEntraIdResponse,
  TAzureEntraIdConnectionClientSecretCredentials,
  TAzureEntraIdConnectionConfig
} from "../../models/providers/azure-entra-id/azure-entra-id-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { AzureTokenClient, cachedManagedIdentityAccessToken, isAzureAccessTokenValid } from "../shared-azure/client";

type TAzureSyncJob = {
  templateId: string;
  schedule?: {
    state?: string;
  };
};

type TAzureSyncJobsResponse = {
  value: TAzureSyncJob[];
};

type TAzureServicePrincipal = {
  id: string;
  displayName: string;
  appId: string;
};

type TAzureServicePrincipalsResponse = {
  value: TAzureServicePrincipal[];
  "@odata.nextLink"?: string;
};

const SCIM_SERVICE_PRINCIPALS_LIMIT = 5;

export type TAzureEntraIdClientDeps = {
  connectionAccessService: TRefreshedCredentialsWriter;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
};

// Validating a connection's config needs no stored connection, so it never reads or writes cached credentials
type TAzureEntraIdValidationDeps = Pick<TAzureEntraIdClientDeps, "oidcIssuerService">;

export const azureEntraIdConnectionOption = () => {
  return {
    name: "Azure Entra ID" as const,
    app: AppConnectionProvider.AzureEntraId as const,
    methods: Object.values(AzureEntraIdConnectionMethod) as [
      AzureEntraIdConnectionMethod.ClientSecret,
      AzureEntraIdConnectionMethod.ManagedIdentity
    ]
  };
};

/** Talks to Microsoft Entra and Graph as one Azure Entra ID connection. */
export class AzureEntraIdClient {
  constructor(connection: { id: string }, deps: TAzureEntraIdClientDeps);

  constructor(connection: TAzureEntraIdConnectionConfig, deps: TAzureEntraIdValidationDeps);

  constructor(
    private readonly connection: { id: string } | TAzureEntraIdConnectionConfig,
    private readonly deps: TAzureEntraIdClientDeps | TAzureEntraIdValidationDeps
  ) {}

  async getAccessToken() {
    const { id: connectionId } = this.connection as { id: string };
    const { connectionAccessService, oidcIssuerService } = this.deps as TAzureEntraIdClientDeps;

    const appConnection = await connectionAccessService.reveal(connectionId);

    if (!appConnection) {
      throw new EntityNotFoundError({ message: `Connection with ID '${connectionId}' not found` });
    }

    if (appConnection.app !== AppConnectionProvider.AzureEntraId) {
      throw new RuleViolationError({
        message: `Connection with ID '${connectionId}' is not an Azure Entra ID connection`
      });
    }

    const currentTime = Date.now();

    switch (appConnection.method as string) {
      case AzureEntraIdConnectionMethod.ClientSecret: {
        const clientSecretCredentials = appConnection.credentials as TAzureEntraIdConnectionClientSecretCredentials;

        const { accessToken, expiresAt, clientId, clientSecret, tenantId } = clientSecretCredentials;

        if (isAzureAccessTokenValid({ accessToken, expiresAt })) {
          return accessToken;
        }

        const { data: clientData } = await new AzureTokenClient(
          tenantId
        ).withClientSecret<ExchangeCodeAzureEntraIdResponse>({
          scope: `https://graph.microsoft.com/.default`,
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
      }
      case AzureEntraIdConnectionMethod.ManagedIdentity:
        return cachedManagedIdentityAccessToken(
          { appConnection, scope: "https://graph.microsoft.com/.default" },
          { connectionAccessService, oidcIssuerService }
        );
      default:
        throw new ExternalSystemError({
          message: `Unhandled Azure Entra ID connection method: ${appConnection.method as AzureEntraIdConnectionMethod}`
        });
    }
  }

  async listScimServicePrincipals(search?: string) {
    const accessToken = await this.getAccessToken();

    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json"
    };

    // Build the Graph API URL with optional search filter and limited page size
    let url = `https://graph.microsoft.com/v1.0/servicePrincipals?$top=${SCIM_SERVICE_PRINCIPALS_LIMIT}&$select=id,displayName,appId`;

    if (search) {
      const re2Pattern = new RE2(/[^a-zA-Z0-9 -]/g);
      const sanitizedSearch = re2Pattern.replace(search, "");
      if (sanitizedSearch) {
        url += `&$filter=startswith(displayName,'${sanitizedSearch}')`;
      }
    }

    const data = await this.graphRequest<TAzureServicePrincipalsResponse>(
      url,
      headers,
      "list service principals from Microsoft Graph"
    );

    // Filter to only those with SCIM synchronization jobs
    const scimServicePrincipals: { id: string; displayName: string; appId: string }[] = [];

    const checkScimServicePrincipal = async (sp: TAzureServicePrincipal) => {
      try {
        const jobsData = await this.graphRequest<TAzureSyncJobsResponse>(
          `https://graph.microsoft.com/v1.0/servicePrincipals/${sp.id}/synchronization/jobs`,
          headers,
          `fetch synchronization jobs for service principal '${sp.displayName}'`
        );

        if (jobsData.value.length > 0) {
          scimServicePrincipals.push({
            id: sp.id,
            displayName: sp.displayName,
            appId: sp.appId
          });
        }
      } catch {
        // SP doesn't have synchronization configured, skip
      }
    };

    await Promise.all(data.value.map(checkScimServicePrincipal));

    return scimServicePrincipals;
  }

  // eslint-disable-next-line class-methods-use-this
  private async graphRequest<T>(url: string, headers: Record<string, string>, description: string): Promise<T> {
    try {
      const { data } = await request.get<T>(url, { headers });
      return data;
    } catch (err: unknown) {
      if (err instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to ${description}: ${
            (err.response?.data as { error?: { message?: string } })?.error?.message || err.message
          }`
        });
      }
      throw new RuleViolationError({
        message: `Failed to ${description}`
      });
    }
  }

  async validateCredentials() {
    const config = this.connection as TAzureEntraIdConnectionConfig;
    const { oidcIssuerService } = this.deps;
    const { credentials: inputCredentials, method, orgId, projectId, connection } = config;

    switch (method) {
      case AzureEntraIdConnectionMethod.ClientSecret: {
        const { tenantId, clientId, clientSecret, clientSecretKeyId } = inputCredentials as {
          tenantId: string;
          clientId: string;
          clientSecret: string;
          clientSecretKeyId?: string;
        };

        try {
          const { data: clientData } = await new AzureTokenClient(
            tenantId
          ).withClientSecret<ExchangeCodeAzureEntraIdResponse>({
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
      case AzureEntraIdConnectionMethod.ManagedIdentity: {
        const { tenantId, clientId } = inputCredentials as { tenantId: string; clientId: string };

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
          message: `Unhandled Azure Entra ID connection method: ${method as AzureEntraIdConnectionMethod}`
        });
    }
  }
}
