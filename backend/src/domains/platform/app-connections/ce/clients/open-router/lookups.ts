import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOpenRouterConnection } from "../../models/providers/open-router/open-router-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { OpenRouterClient } from "./client";

/** What the OpenRouter connection routes look up, as the actor. */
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
