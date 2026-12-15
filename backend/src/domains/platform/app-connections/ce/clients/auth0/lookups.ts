import { TActorContext } from "@app/domains/lib/actor-context";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAuth0Connection } from "../../models/providers/auth0/auth0-connection-types";
import { TConnectAppConnection, TRefreshedCredentialsWriter } from "../../services/dependencies";
import { Auth0Client } from "./client";

/** What the Auth0 connection routes look up, as the actor. */
export class Auth0Lookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
    private readonly kmsDataKeyService: TKmsDataKeyService
  ) {}

  async listClients(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAuth0Connection>(
      AppConnectionProvider.Auth0,
      connectionId,
      actor
    );

    const clients = await new Auth0Client(appConnection, this.connectionAccessService).listClients();

    return clients.map((client) => ({ id: client.client_id, name: client.name }));
  }
}
