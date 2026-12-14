import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOpenRouterConnection } from "../../models/providers/open-router/open-router-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listOpenRouterWorkspaces } from "./open-router-connection-fns";

export class OpenRouterConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listWorkspaces(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TOpenRouterConnection>(
      AppConnectionProvider.OpenRouter,
      connectionId,
      actor
    );
    return listOpenRouterWorkspaces(appConnection);
  }
}
