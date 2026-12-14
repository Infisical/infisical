import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TRenderConnection } from "../../models/providers/render/render-connection-types";
import { listRenderEnvironmentGroups, listRenderServices } from "./render-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TRenderConnection>;

export class RenderConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listServices(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Render, connectionId, actor);
    try {
      const services = await listRenderServices(appConnection);

      return services;
    } catch (error) {
      logger.error(error, "Failed to list services for Render connection");
      return [];
    }
  }

  async listEnvironmentGroups(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Render, connectionId, actor);
    try {
      const groups = await listRenderEnvironmentGroups(appConnection);

      return groups;
    } catch (error) {
      logger.error(error, "Failed to list environment groups for Render connection");
      return [];
    }
  }
}
