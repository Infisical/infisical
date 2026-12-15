import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TConvexConnection } from "../../models/providers/convex/convex-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { ConvexClient } from "./client";
import { convexErrorMessage } from "./errors";

/** What the Convex connection routes look up, as the actor. */
export class ConvexLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listDeployments(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TConvexConnection>(
      AppConnectionProvider.Convex,
      connectionId,
      actor
    );

    try {
      return await new ConvexClient(appConnection).listDeployments();
    } catch (error) {
      logger.error(error, `Failed to list Convex deployments [connectionId=${connectionId}]`);
      throw new RuleViolationError({
        message: `Failed to list Convex deployments: ${convexErrorMessage(error)}`
      });
    }
  }
}
