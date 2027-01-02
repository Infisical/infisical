import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TVercelConnection } from "../../models/providers/vercel/vercel-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { VercelClient } from "./client";

export class VercelLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext, projectSearch?: string) {
    const appConnection = await this.getAppConnection<TVercelConnection>(
      AppConnectionProvider.Vercel,
      connectionId,
      actor
    );
    try {
      return await new VercelClient(appConnection).listProjects(projectSearch);
    } catch (error) {
      logger.error(error, "Failed to establish connection with Vercel");
      if (error instanceof RuleViolationError) throw error;
      throw new RuleViolationError({
        cause: error,
        message: "Could not load Vercel projects. Try again later."
      });
    }
  }
}
