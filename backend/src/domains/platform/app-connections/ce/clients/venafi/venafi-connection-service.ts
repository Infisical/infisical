import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TVenafiConnection } from "../../models/providers/venafi/venafi-connection-types";
import { listVenafiApplications, listVenafiIssuingTemplates } from "./venafi-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TVenafiConnection>;

export class VenafiConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listApplications(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Venafi, connectionId, actor);
    return listVenafiApplications(appConnection);
  }

  async listIssuingTemplates(connectionId: string, applicationId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Venafi, connectionId, actor);
    return listVenafiIssuingTemplates(appConnection, applicationId);
  }
}
