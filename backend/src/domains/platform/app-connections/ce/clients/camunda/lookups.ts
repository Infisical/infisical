import { TActorContext } from "@app/domains/lib/actor-context";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TCamundaConnection } from "../../models/providers/camunda/camunda-connection-types";
import { TConnectAppConnection, TRefreshedCredentialsWriter } from "../../services/dependencies";
import { CamundaClient } from "./client";

/** What the Camunda connection routes look up, as the actor. */
export class CamundaLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
    private readonly kmsDataKeyService: TKmsDataKeyService
  ) {}

  async listClusters(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCamundaConnection>(
      AppConnectionProvider.Camunda,
      connectionId,
      actor
    );

    const clusters = await new CamundaClient(appConnection, this.connectionAccessService).listClusters();

    return clusters;
  }
}
