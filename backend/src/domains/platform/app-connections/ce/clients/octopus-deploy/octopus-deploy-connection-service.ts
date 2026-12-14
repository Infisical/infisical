import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TOctopusDeployConnection } from "../../models/providers/octopus-deploy/octopus-deploy-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import {
  getOctopusDeployProjects,
  getOctopusDeployScopeValues,
  getOctopusDeploySpaces
} from "./octopus-deploy-connection-fns";

export class OctopusDeployConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listSpaces(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TOctopusDeployConnection>(
      AppConnectionProvider.OctopusDeploy,
      connectionId,
      actor
    );
    try {
      const spaces = await getOctopusDeploySpaces(appConnection);

      return spaces;
    } catch (error) {
      logger.error({ error, connectionId, actor: actor.principal.type }, "Failed to list Octopus Deploy spaces");
      return [];
    }
  }

  async listProjects(connectionId: string, spaceId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TOctopusDeployConnection>(
      AppConnectionProvider.OctopusDeploy,
      connectionId,
      actor
    );

    try {
      const projects = await getOctopusDeployProjects(appConnection, spaceId);

      return projects;
    } catch (error) {
      logger.error(
        { error, connectionId, spaceId, actor: actor.principal.type },
        "Failed to list Octopus Deploy projects"
      );
      return [];
    }
  }

  async getScopeValues(connectionId: string, spaceId: string, projectId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TOctopusDeployConnection>(
      AppConnectionProvider.OctopusDeploy,
      connectionId,
      actor
    );

    try {
      const scopeValues = await getOctopusDeployScopeValues(appConnection, spaceId, projectId);

      return scopeValues;
    } catch (error) {
      logger.error(
        { error, connectionId, spaceId, projectId, actor: actor.principal.type },
        "Failed to get Octopus Deploy scope values"
      );
      return null;
    }
  }
}
