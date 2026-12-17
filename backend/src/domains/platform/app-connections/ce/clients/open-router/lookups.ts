import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOpenRouterConnection } from "../../models/providers/open-router/open-router-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { OpenRouterClient } from "./client";

export class OpenRouterLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listWorkspaces(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TOpenRouterConnection>(
      AppConnectionProvider.OpenRouter,
      connectionId,
      actor
    );
    return new OpenRouterClient(appConnection).listWorkspaces();
  }
}
