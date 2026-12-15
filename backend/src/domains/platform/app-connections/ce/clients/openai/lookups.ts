import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOpenAIConnection } from "../../models/providers/openai/openai-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { OpenAIClient } from "./client";

/** What the OpenAI connection routes look up, as the actor. */
export class OpenAILookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TOpenAIConnection>(
      AppConnectionProvider.OpenAI,
      connectionId,
      actor
    );
    return new OpenAIClient(appConnection).listProjects();
  }
}
