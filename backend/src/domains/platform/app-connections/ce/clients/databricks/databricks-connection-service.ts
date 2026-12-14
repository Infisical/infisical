import { TActorContext } from "@app/domains/lib/actor-context";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TDatabricksConnection,
  TDatabricksGatewayDeps,
  TDatabricksListSecretScopesResponse,
  TDatabricksListServicePrincipalsResponse
} from "../../models/providers/databricks/databricks-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { databricksRequest, getDatabricksConnectionAccessToken } from "./databricks-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TDatabricksConnection>;

const listDatabricksSecretScopes = async (
  appConnection: TDatabricksConnection,
  connectionAccessService: TRefreshedCredentialsWriter,
  kmsDataKeyService: TKmsDataKeyService,
  deps: TDatabricksGatewayDeps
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
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly gatewayV2Service?: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
    private readonly gatewayPoolService?: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
  ) {}

  async listSecretScopes(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Databricks, connectionId, actor);

    const secretScopes = await listDatabricksSecretScopes(
      appConnection,
      this.connectionAccessService,
      this.kmsDataKeyService,
      {
        gatewayV2Service: this.gatewayV2Service,
        gatewayPoolService: this.gatewayPoolService
      }
    );

    return secretScopes;
  }

  async listServicePrincipals(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Databricks, connectionId, actor);

    const servicePrincipals = await listDatabricksServicePrincipals(
      appConnection,
      this.connectionAccessService,
      this.kmsDataKeyService
    );

    return servicePrincipals;
  }
}
