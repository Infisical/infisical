import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDopplerConnection } from "../../models/providers/doppler/doppler-connection-types";
import {
  getDopplerSecrets,
  listDopplerConfigs,
  listDopplerEnvironments,
  listDopplerProjects
} from "./doppler-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TDopplerConnection>;

export class DopplerConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Doppler, connectionId, actor);
    try {
      return await listDopplerProjects(appConnection);
    } catch (error) {
      logger.error(error, "Failed to list projects for Doppler connection");
      return [];
    }
  }

  async listEnvironments(connectionId: string, projectSlug: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Doppler, connectionId, actor);
    try {
      return await listDopplerEnvironments(appConnection, projectSlug);
    } catch (error) {
      logger.error(error, "Failed to list environments for Doppler connection");
      return [];
    }
  }

  async listConfigs(connectionId: string, projectSlug: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Doppler, connectionId, actor);
    try {
      return await listDopplerConfigs(appConnection, projectSlug);
    } catch (error) {
      logger.error(error, "Failed to list configs for Doppler connection");
      return [];
    }
  }

  async getSecrets(connectionId: string, projectSlug: string, environmentSlug: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Doppler, connectionId, actor);
    return getDopplerSecrets(appConnection, projectSlug, environmentSlug);
  }
}
