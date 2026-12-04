import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  databricksRequest,
  getDatabricksConnectionAccessToken
} from "@app/services/app-connection/databricks/databricks-connection-fns";
import {
  TDatabricksConnection,
  TDatabricksGatewayDeps,
  TDatabricksListSecretScopesResponse,
  TDatabricksListServicePrincipalsResponse
} from "@app/services/app-connection/databricks/databricks-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TDatabricksConnection>;

const listDatabricksSecretScopes = async (
  appConnection: TDatabricksConnection,
  appConnectionDAL: Pick<TAppConnectionDALFactory, "updateById">,
  kmsDataKeyService: TKmsDataKeyService,
  deps: TDatabricksGatewayDeps
) => {
  const accessToken = await getDatabricksConnectionAccessToken(
    appConnection,
    appConnectionDAL,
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
  appConnectionDAL: Pick<TAppConnectionDALFactory, "updateById">,
  kmsDataKeyService: TKmsDataKeyService
) => {
  const accessToken = await getDatabricksConnectionAccessToken(appConnection, appConnectionDAL, kmsDataKeyService);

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

export const databricksConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  appConnectionDAL: Pick<TAppConnectionDALFactory, "updateById">,
  kmsDataKeyService: TKmsDataKeyService,
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
) => {
  const listSecretScopes = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.Databricks, connectionId, actor);

    const secretScopes = await listDatabricksSecretScopes(appConnection, appConnectionDAL, kmsDataKeyService, {
      gatewayConnectionService,
      gatewayRoutingService
    });

    return secretScopes;
  };

  const listServicePrincipals = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.Databricks, connectionId, actor);

    const servicePrincipals = await listDatabricksServicePrincipals(appConnection, appConnectionDAL, kmsDataKeyService);

    return servicePrincipals;
  };

  return {
    listSecretScopes,
    listServicePrincipals
  };
};
