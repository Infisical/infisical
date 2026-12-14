import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAnthropicConnection } from "../../models/providers/anthropic/anthropic-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { getAnthropicErrorMessage, listAnthropicModels } from "./anthropic-connection-fns";

export class AnthropicConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listModels(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAnthropicConnection>(
      AppConnectionProvider.Anthropic,
      connectionId,
      actor
    );
    try {
      return await listAnthropicModels(appConnection);
    } catch (error) {
      logger.warn(
        { message: getAnthropicErrorMessage(error) },
        `Failed to list Anthropic models [connectionId=${connectionId}]`
      );
      throw new RuleViolationError({ message: `Couldn't list models: ${getAnthropicErrorMessage(error)}` });
    }
  }
}
