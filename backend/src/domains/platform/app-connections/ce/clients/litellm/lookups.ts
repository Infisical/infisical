import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TLiteLLMConnection } from "../../models/providers/litellm/litellm-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { LiteLLMClient } from "./client";

/** What the LiteLLM connection routes look up, as the actor. */
export class LiteLLMLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listUsers(connectionId: string, actor: TActorContext, search?: string) {
    const appConnection = await this.getAppConnection<TLiteLLMConnection>(
      AppConnectionProvider.LiteLLM,
      connectionId,
      actor
    );
    return new LiteLLMClient(appConnection).listUsers(search);
  }

  async listTeams(connectionId: string, actor: TActorContext, search?: string) {
    const appConnection = await this.getAppConnection<TLiteLLMConnection>(
      AppConnectionProvider.LiteLLM,
      connectionId,
      actor
    );
    return new LiteLLMClient(appConnection).listTeams(search);
  }

  async listModels(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TLiteLLMConnection>(
      AppConnectionProvider.LiteLLM,
      connectionId,
      actor
    );
    return new LiteLLMClient(appConnection).listModels();
  }
}
