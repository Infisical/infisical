import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TVenafiConnection } from "../../models/providers/venafi/venafi-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listVenafiApplications, listVenafiIssuingTemplates } from "./venafi-connection-fns";

export class VenafiConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listApplications(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TVenafiConnection>(
      AppConnectionProvider.Venafi,
      connectionId,
      actor
    );
    return listVenafiApplications(appConnection);
  }

  async listIssuingTemplates(connectionId: string, applicationId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TVenafiConnection>(
      AppConnectionProvider.Venafi,
      connectionId,
      actor
    );
    return listVenafiIssuingTemplates(appConnection, applicationId);
  }
}
