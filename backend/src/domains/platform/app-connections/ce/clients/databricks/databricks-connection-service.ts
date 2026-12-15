import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TDatabricksConnection,
  TDatabricksListSecretScopesResponse,
  TDatabricksListServicePrincipalsResponse
} from "../../models/providers/databricks/databricks-connection-types";
import { TConnectAppConnection, TRefreshedCredentialsWriter } from "../../services/dependencies";
import { TGatewayRequestDeps } from "../shared-gateway/gateway-request";
import { databricksRequest, getDatabricksConnectionAccessToken } from "./databricks-connection-fns";

const listDatabricksSecretScopes = async (
  appConnection: TDatabricksConnection,
  connectionAccessService: TRefreshedCredentialsWriter,
  kmsDataKeyService: TKmsDataKeyService,
  deps: TGatewayRequestDeps
) => {
  const accessToken = await getDatabricksConnectionAccessToken(
    appConnection,
    connectionAccessService,
    kmsDataKeyService,
    deps
  );

  const data = await databricksRequest<TDatabricksListSecretScopesResponse>(
    appConnection,
    {
      method: "GET",
      path: "/api/2.0/secrets/scopes/list",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Accept-Encoding": "application/json"
      }
    },
    deps
  );

  // not present in response if no scopes exists
  return data.scopes ?? [];
};

const listDatabricksServicePrincipals = async (
  appConnection: TDatabricksConnection,
  connectionAccessService: TRefreshedCredentialsWriter,
  kmsDataKeyService: TKmsDataKeyService
) => {
  const accessToken = await getDatabricksConnectionAccessToken(
    appConnection,
    connectionAccessService,
    kmsDataKeyService
  );

  const allServicePrincipals: Array<{ id: string; name: string; clientId: string }> = [];
  let startIndex = 1;
  const itemsPerPage = 100;
  const maxPages = 20;
  let currentPage = 0;

  while (currentPage < maxPages) {
    // eslint-disable-next-line no-await-in-loop
    const data = await databricksRequest<TDatabricksListServicePrincipalsResponse>(appConnection, {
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

    startIndex += itemsPerPage;
  }

  return allServicePrincipals;
};

export class DatabricksConnectionService {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly gatewayConnectionService?: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listSecretScopes(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDatabricksConnection>(
      AppConnectionProvider.Databricks,
      connectionId,
      actor
    );

    const secretScopes = await listDatabricksSecretScopes(
      appConnection,
      this.connectionAccessService,
      this.kmsDataKeyService,
      {
        gatewayConnectionService: this.gatewayConnectionService,
        gatewayRoutingService: this.gatewayRoutingService
      }
    );

    return secretScopes;
  }

  async listServicePrincipals(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDatabricksConnection>(
      AppConnectionProvider.Databricks,
      connectionId,
      actor
    );

    const servicePrincipals = await listDatabricksServicePrincipals(
      appConnection,
      this.connectionAccessService,
      this.kmsDataKeyService
    );

    return servicePrincipals;
  }
}
