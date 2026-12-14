import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TJenkinsConnection } from "../../models/providers/jenkins/jenkins-connection-types";
import { listJenkinsFolders } from "./jenkins-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TJenkinsConnection>;

export class JenkinsConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly gatewayConnectionService?: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listFolders(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Jenkins, connectionId, actor);

    return listJenkinsFolders(appConnection, {
      gatewayConnectionService: this.gatewayConnectionService,
      gatewayRoutingService: this.gatewayRoutingService
    });
  }
}
