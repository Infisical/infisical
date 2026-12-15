import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TJenkinsConnection } from "../../models/providers/jenkins/jenkins-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { JenkinsClient } from "./client";

/** What the Jenkins connection routes look up, as the actor. */
export class JenkinsLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly gatewayConnectionService?: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listFolders(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TJenkinsConnection>(
      AppConnectionProvider.Jenkins,
      connectionId,
      actor
    );

    return new JenkinsClient(appConnection, {
      gatewayConnectionService: this.gatewayConnectionService,
      gatewayRoutingService: this.gatewayRoutingService
    }).listFolders();
  }
}
