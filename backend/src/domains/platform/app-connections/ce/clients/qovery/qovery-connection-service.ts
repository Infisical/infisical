import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TQoveryConnection } from "../../models/providers/qovery/qovery-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listQoveryEnvironments, listQoveryOrganizations, listQoveryProjects } from "./qovery-connection-fns";

export class QoveryConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TQoveryConnection>(
      AppConnectionProvider.Qovery,
      connectionId,
      actor
    );
    try {
      return await listQoveryOrganizations(appConnection);
    } catch (error) {
      logger.error(error, "Failed to list organizations for Qovery connection");
      return [];
    }
  }

  async listProjects(connectionId: string, organizationId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TQoveryConnection>(
      AppConnectionProvider.Qovery,
      connectionId,
      actor
    );
    try {
      return await listQoveryProjects(appConnection, organizationId);
    } catch (error) {
      logger.error(error, "Failed to list projects for Qovery connection");
      return [];
    }
  }

  async listEnvironments(connectionId: string, projectId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TQoveryConnection>(
      AppConnectionProvider.Qovery,
      connectionId,
      actor
    );
    try {
      return await listQoveryEnvironments(appConnection, projectId);
    } catch (error) {
      logger.error(error, "Failed to list environments for Qovery connection");
      return [];
    }
  }
}
