import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOpenAIConnection } from "../../models/providers/openai/openai-connection-types";
import { listOpenAIProjects } from "./openai-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TOpenAIConnection>;

export class OpenaiConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.OpenAI, connectionId, actor);
    return listOpenAIProjects(appConnection);
  }
}
