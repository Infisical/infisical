import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAzureADCSConnection } from "../../models/providers/azure-adcs/azure-adcs-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { AzureAdcsClient } from "./client";

/** What the Azure ADCS connection routes look up, as the actor. */
export class AzureAdcsLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listTemplates(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAzureADCSConnection>(
      AppConnectionProvider.AzureADCS,
      connectionId,
      actor
    );
    const { credentials } = appConnection;
    const client = new AzureAdcsClient({
      username: credentials.username,
      password: credentials.password,
      adcsUrl: credentials.adcsUrl,
      sslRejectUnauthorized: credentials.sslRejectUnauthorized ?? true,
      sslCertificate: credentials.sslCertificate
    });
    return client.listTemplates();
  }
}
