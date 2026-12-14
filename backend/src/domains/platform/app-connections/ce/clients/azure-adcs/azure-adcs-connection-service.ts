import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAzureADCSConnection } from "../../models/providers/azure-adcs/azure-adcs-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { createAdcsHttpClient, listAdcsTemplates } from "./azure-adcs-connection-fns";

export class AzureAdcsConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listTemplates(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAzureADCSConnection>(
      AppConnectionProvider.AzureADCS,
      connectionId,
      actor
    );
    const { credentials } = appConnection;
    const client = createAdcsHttpClient(
      credentials.username,
      credentials.password,
      credentials.adcsUrl,
      credentials.sslRejectUnauthorized ?? true,
      credentials.sslCertificate
    );
    return listAdcsTemplates(client);
  }
}
