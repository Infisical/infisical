import { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { request } from "@app/lib/config/request";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TAzureClientSecretsConnection,
  TAzureClientSecretsListRegisteredAppsResponse,
  TAzureClientSecretsRegisteredApp
} from "../../models/providers/azure-client-secrets/azure-client-secrets-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { getAzureClientSecretsConnectionAccessToken } from "./azure-client-secrets-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TAzureClientSecretsConnection>;

const listAzureRegisteredApps = async (
  appConnection: TAzureClientSecretsConnection,
  connectionAccessService: TRefreshedCredentialsWriter,
  kmsDataKeyService: TKmsDataKeyService,
  instanceConfigService: TInstanceConfigService,
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">
) => {
  const accessToken = await getAzureClientSecretsConnectionAccessToken(
    appConnection.id,
    connectionAccessService,
    kmsDataKeyService,
    instanceConfigService,
    oidcIssuerService
  );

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
};

export const azureClientSecretsConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  connectionAccessService: TRefreshedCredentialsWriter,
  kmsDataKeyService: TKmsDataKeyService,
  instanceConfigService: TInstanceConfigService,
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">
) => {
  const listApps = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnectionProvider.AzureClientSecrets, connectionId, actor);

    const apps = await listAzureRegisteredApps(
      appConnection,
      connectionAccessService,
      kmsDataKeyService,
      instanceConfigService,
      oidcIssuerService
    );

    return apps.map((app) => ({
      id: app.id,
      name: app.displayName,
      appId: app.appId
    }));
  };

  return {
    listApps
  };
};
