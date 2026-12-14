import { TActorContext } from "@app/domains/lib/actor-context";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TCamundaConnection,
  TCamundaListClustersResponse
} from "../../models/providers/camunda/camunda-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { getCamundaConnectionAccessToken } from "./camunda-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TCamundaConnection>;

const listCamundaClusters = async (
  appConnection: TCamundaConnection,
  connectionAccessService: TRefreshedCredentialsWriter,
  kmsDataKeyService: TKmsDataKeyService
) => {
  const accessToken = await getCamundaConnectionAccessToken(appConnection, connectionAccessService, kmsDataKeyService);

  const { data } = await request.get<TCamundaListClustersResponse>(`${IntegrationUrls.CAMUNDA_API_URL}/clusters`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Accept-Encoding": "application/json"
    }
  });

  return data ?? [];
};

export class CamundaConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
    private readonly kmsDataKeyService: TKmsDataKeyService
  ) {}

  async listClusters(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Camunda, connectionId, actor);

    const clusters = await listCamundaClusters(appConnection, this.connectionAccessService, this.kmsDataKeyService);

    return clusters;
  }
}
