import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TLiteLLMConnection } from "../../models/providers/litellm/litellm-connection-types";
import { listLiteLLMModels, listLiteLLMTeams, listLiteLLMUsers } from "./litellm-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TLiteLLMConnection>;

export class LiteLLMConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listUsers(connectionId: string, actor: TActorContext, search?: string) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.LiteLLM, connectionId, actor);
    return listLiteLLMUsers(appConnection, search);
  }

  async listTeams(connectionId: string, actor: TActorContext, search?: string) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.LiteLLM, connectionId, actor);
    return listLiteLLMTeams(appConnection, search);
  }

  async listModels(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.LiteLLM, connectionId, actor);
    return listLiteLLMModels(appConnection);
  }
}
