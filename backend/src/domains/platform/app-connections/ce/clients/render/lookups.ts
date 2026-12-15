import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TRenderConnection } from "../../models/providers/render/render-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { RenderClient } from "./client";

/** What the Render connection routes look up, as the actor. */
export class RenderLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listServices(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TRenderConnection>(
      AppConnectionProvider.Render,
      connectionId,
      actor
    );
    try {
      const services = await new RenderClient(appConnection).listServices();

      return services;
    } catch (error) {
      logger.error(error, "Failed to list services for Render connection");
      return [];
    }
  }

  async listEnvironmentGroups(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TRenderConnection>(
      AppConnectionProvider.Render,
      connectionId,
      actor
    );
    try {
      const groups = await new RenderClient(appConnection).listEnvironmentGroups();

      return groups;
    } catch (error) {
      logger.error(error, "Failed to list environment groups for Render connection");
      return [];
    }
  }
}
