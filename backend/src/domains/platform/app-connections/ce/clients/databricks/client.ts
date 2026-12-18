import { AxiosError, AxiosRequestConfig } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { DatabricksConnectionMethod } from "../../models/providers/databricks/databricks-connection-enums";
import {
  TAuthorizeDatabricksConnection,
  TDatabricksConnection,
  TDatabricksListSecretScopesResponse,
  TDatabricksListServicePrincipalsResponse,
  TDatabricksRequestConfig
} from "../../models/providers/databricks/databricks-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { gatewayHttpRequest, resolveRequestGatewayId, TGatewayRequestDeps } from "../shared-gateway/gateway-request";

type TDatabricksRequest = Pick<AxiosRequestConfig, "method" | "data" | "params" | "auth"> & {
  path: string;
  headers?: Record<string, string>;
};

export const databricksConnectionOption = () => {
  return {
    name: "Databricks" as const,
    app: AppConnectionProvider.Databricks as const,
    methods: Object.values(DatabricksConnectionMethod) as [DatabricksConnectionMethod.ServicePrincipal]
  };
};

// A caller that doesn't pass the gateway services would otherwise reach the workspace over the internet, bypassing the
// Gateway the connection is configured to use
export const assertDatabricksGatewaySupported = (
  { gatewayId, gatewayPoolId }: Pick<TDatabricksRequestConfig, "gatewayId" | "gatewayPoolId">,
  { gatewayConnectionService, gatewayRoutingService }: TGatewayRequestDeps
) => {
  if (gatewayPoolId && !gatewayRoutingService) {
    throw new RuleViolationError({
      message: "This Databricks connection uses a Gateway pool, which is not supported on this operation"
    });
  }

  if ((gatewayId || gatewayPoolId) && !gatewayConnectionService) {
    throw new RuleViolationError({
      message: "This Databricks connection uses a Gateway, which is not supported on this operation"
    });
  }
};

// `getAccessToken` needs the stored connection since it saves the token it refreshes.
export class DatabricksClient<TConnection extends TDatabricksRequestConfig = TDatabricksRequestConfig> {
  constructor(
    private readonly connection: TConnection,
    private readonly deps: TGatewayRequestDeps = {}
  ) {}

  async request<T>({ path, headers, ...requestConfig }: TDatabricksRequest): Promise<T> {
    const { credentials } = this.connection;

    assertDatabricksGatewaySupported(this.connection, this.deps);

    const gatewayId = await resolveRequestGatewayId("Databricks", this.connection, this.deps);

    const url = new URL(`${removeTrailingSlash(credentials.workspaceUrl)}${path}`);

    return gatewayHttpRequest<T>(
      { providerName: "Databricks", gatewayId, url, config: { ...requestConfig, headers } },
      this.deps.gatewayConnectionService
    );
  }

  async getAccessToken(
    this: DatabricksClient<TDatabricksConnection>,
    connectionAccessService: TRefreshedCredentialsWriter
  ) {
    const { id, credentials, gatewayId, gatewayPoolId } = this.connection;

    // checked before the cached token is returned, since a caller without gateway support goes on to call the
    // workspace directly with it
    assertDatabricksGatewaySupported({ gatewayId, gatewayPoolId }, this.deps);

    const { accessToken, expiresAt } = credentials;

    // get new token if less than 10 minutes from expiry
    if (Date.now() < expiresAt - 10_000) {
      return accessToken;
    }

    const authData = await this.authorize();

    const updatedCredentials: TDatabricksConnection["credentials"] = {
      ...credentials,
      ...authData
    };

    await connectionAccessService.saveRefreshedCredentials(id, updatedCredentials);

    return authData.accessToken;
  }

  async listSecretScopes(accessToken: string) {
    const data = await this.request<TDatabricksListSecretScopesResponse>({
      method: "GET",
      path: "/api/2.0/secrets/scopes/list",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Accept-Encoding": "application/json"
      }
    });

    // not present in response if no scopes exists
    return data.scopes ?? [];
  }

  async listServicePrincipals(accessToken: string) {
    const allServicePrincipals: Array<{ id: string; name: string; clientId: string }> = [];
    let startIndex = 1;
    const itemsPerPage = 100;
    const maxPages = 20;
    let currentPage = 0;

    while (currentPage < maxPages) {
      // eslint-disable-next-line no-await-in-loop
      const data = await this.request<TDatabricksListServicePrincipalsResponse>({
        method: "GET",
        path: "/api/2.0/preview/scim/v2/ServicePrincipals",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        },
        params: {
          startIndex,
          count: itemsPerPage
        }
      });

      const resources = data.Resources ?? [];
      allServicePrincipals.push(
        ...resources.map((sp) => ({
          id: sp.id,
          name: sp.displayName,
          clientId: sp.applicationId || ""
        }))
      );

      currentPage += 1;

      const totalResults = data.totalResults ?? resources.length;
      if (allServicePrincipals.length >= totalResults || resources.length < itemsPerPage) {
        break;
      }

      if (currentPage >= maxPages) {
        logger.warn(
          { count: allServicePrincipals.length, totalResults },
          `Databricks service principal list truncated after ${maxPages} pages`
        );
      }

      startIndex += itemsPerPage;
    }

    return allServicePrincipals;
  }

  async validateCredentials() {
    const { credentials } = this.connection;

    try {
      const { accessToken, expiresAt } = await this.authorize();

      return {
        ...credentials,
        accessToken,
        expiresAt
      };
    } catch (e: unknown) {
      if (isBadRequestError(e)) throw e;

      throw new RuleViolationError({
        message: `Unable to validate connection: ${
          (e instanceof AxiosError && (e.response?.data as { error_description?: string })?.error_description) ||
          (e instanceof AxiosError &&
            !e.response &&
            "unable to reach the Databricks workspace, verify the workspace URL and Gateway") ||
          "verify credentials"
        }`
      });
    }
  }

  private async authorize() {
    const { clientId, clientSecret, scopes } = this.connection.credentials;

    const data = await this.request<TAuthorizeDatabricksConnection>({
      method: "POST",
      path: "/oidc/v1/token",
      data: new URLSearchParams({ grant_type: "client_credentials", scope: scopes?.join(" ") || "all-apis" }),
      auth: {
        username: clientId,
        password: clientSecret
      },
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      }
    });

    return { accessToken: data.access_token, expiresAt: data.expires_in * 1000 + Date.now() };
  }
}
