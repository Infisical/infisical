import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { THasuraCloudConnection } from "../../models/providers/hasura-cloud/hasura-cloud-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { HasuraCloudClient } from "./client";

/** What the Hasura Cloud connection routes look up, as the actor. */
export class HasuraCloudLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<THasuraCloudConnection>(
      AppConnectionProvider.HasuraCloud,
      connectionId,
      actor
    );
    try {
      const projects = await new HasuraCloudClient(appConnection).listProjects();

      return projects;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Hasura Cloud");
      return [];
    }
  }
}
