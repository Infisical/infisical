import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TLiteLLMConnection } from "../../models/providers/litellm/litellm-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listLiteLLMModels, listLiteLLMTeams, listLiteLLMUsers } from "./litellm-connection-fns";

export class LiteLLMConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listUsers(connectionId: string, actor: TActorContext, search?: string) {
    const appConnection = await this.getAppConnection<TLiteLLMConnection>(
      AppConnectionProvider.LiteLLM,
      connectionId,
      actor
    );
    return listLiteLLMUsers(appConnection, search);
  }

  async listTeams(connectionId: string, actor: TActorContext, search?: string) {
    const appConnection = await this.getAppConnection<TLiteLLMConnection>(
      AppConnectionProvider.LiteLLM,
      connectionId,
      actor
    );
    return listLiteLLMTeams(appConnection, search);
  }

  async listModels(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TLiteLLMConnection>(
      AppConnectionProvider.LiteLLM,
      connectionId,
      actor
    );
    return listLiteLLMModels(appConnection);
  }
}
