import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOpenRouterConnection } from "../../models/providers/open-router/open-router-connection-types";
import { listOpenRouterWorkspaces } from "./open-router-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TOpenRouterConnection>;

export class OpenRouterConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listWorkspaces(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.OpenRouter, connectionId, actor);
    return listOpenRouterWorkspaces(appConnection);
  }
}
