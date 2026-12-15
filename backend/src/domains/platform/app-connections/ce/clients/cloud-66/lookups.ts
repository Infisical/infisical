import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TCloud66Connection } from "../../models/providers/cloud-66/cloud-66-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { Cloud66Client } from "./client";

/** What the Cloud 66 connection routes look up, as the actor. */
export class Cloud66Lookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listStacks(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCloud66Connection>(
      AppConnectionProvider.Cloud66,
      connectionId,
      actor
    );

    try {
      const stacks = await new Cloud66Client(appConnection).listStacks();
      return stacks;
    } catch (error) {
      logger.error(error, `Failed to list Cloud 66 stacks for connection ${connectionId}`);
      throw new RuleViolationError({
        message: `Failed to list Cloud 66 stacks for connection ${connectionId}`,
        cause: error
      });
    }
  }
}
