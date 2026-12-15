import { TActorContext } from "@app/domains/lib/actor-context";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAppConnection } from "../../models/app-connection-types";
import { TConnectAppConnection, TRefreshedCredentialsWriter } from "../../services/dependencies";
import { AzureEntraIdClient } from "./client";

/** What the Azure Entra ID connection routes look up, as the actor. */
export class AzureEntraIdLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
    private readonly oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">
  ) {}

  async listScimServicePrincipals(connectionId: string, actor: TActorContext, search?: string) {
    const appConnection = await this.getAppConnection<TAppConnection>(
      AppConnectionProvider.AzureEntraId,
      connectionId,
      actor
    );

    return new AzureEntraIdClient(appConnection, {
      connectionAccessService: this.connectionAccessService,
      oidcIssuerService: this.oidcIssuerService
    }).listScimServicePrincipals(search);
  }
}
