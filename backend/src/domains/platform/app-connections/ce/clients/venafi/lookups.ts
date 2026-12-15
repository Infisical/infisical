import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TVenafiConnection } from "../../models/providers/venafi/venafi-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { VenafiClient } from "./client";

/** What the Venafi TLS Protect Cloud connection routes look up, as the actor. */
export class VenafiLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listApplications(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TVenafiConnection>(
      AppConnectionProvider.Venafi,
      connectionId,
      actor
    );
    return new VenafiClient(appConnection).listApplications();
  }

  async listIssuingTemplates(connectionId: string, applicationId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TVenafiConnection>(
      AppConnectionProvider.Venafi,
      connectionId,
      actor
    );
    return new VenafiClient(appConnection).listIssuingTemplates(applicationId);
  }
}
