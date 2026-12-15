import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDatabricksConnection } from "../../models/providers/databricks/databricks-connection-types";
import { TConnectAppConnection, TRefreshedCredentialsWriter } from "../../services/dependencies";
import { DatabricksClient } from "./client";

/** What the Databricks connection routes look up, as the actor. */
export class DatabricksLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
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

    const client = new DatabricksClient(appConnection, {
      gatewayConnectionService: this.gatewayConnectionService,
      gatewayRoutingService: this.gatewayRoutingService
    });
    const accessToken = await client.getAccessToken(this.connectionAccessService);
    const secretScopes = await client.listSecretScopes(accessToken);

    return secretScopes;
  }

  async listServicePrincipals(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDatabricksConnection>(
      AppConnectionProvider.Databricks,
      connectionId,
      actor
    );

    const client = new DatabricksClient(appConnection);
    const accessToken = await client.getAccessToken(this.connectionAccessService);
    const servicePrincipals = await client.listServicePrincipals(accessToken);

    return servicePrincipals;
  }
}
