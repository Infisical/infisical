import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TTriggerDevConnection } from "../../models/providers/trigger-dev/trigger-dev-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listTriggerDevEnvironments, listTriggerDevProjects } from "./trigger-dev-connection-fns";

export class TriggerDevConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TTriggerDevConnection>(
      AppConnectionProvider.TriggerDev,
      connectionId,
      actor
    );

    try {
      const projects = await listTriggerDevProjects(appConnection);
      return projects;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Trigger.dev");
      return [];
    }
  }

  async listEnvironments(connectionId: string, projectRef: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TTriggerDevConnection>(
      AppConnectionProvider.TriggerDev,
      connectionId,
      actor
    );

    try {
      const environments = await listTriggerDevEnvironments(appConnection, projectRef);
      return environments;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Trigger.dev");
      return [];
    }
  }
}
