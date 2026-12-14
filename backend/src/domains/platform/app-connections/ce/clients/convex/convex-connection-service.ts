import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TConvexConnection } from "../../models/providers/convex/convex-connection-types";
import { getConvexErrorMessage, listConvexDeployments } from "./convex-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TConvexConnection>;

export class ConvexConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listDeployments(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Convex, connectionId, actor);

    try {
      return await listConvexDeployments(appConnection);
    } catch (error) {
      logger.error(error, `Failed to list Convex deployments [connectionId=${connectionId}]`);
      throw new RuleViolationError({
        message: `Failed to list Convex deployments: ${getConvexErrorMessage(error)}`
      });
    }
  }
}
