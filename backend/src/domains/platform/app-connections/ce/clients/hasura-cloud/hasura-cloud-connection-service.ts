import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { THasuraCloudConnection } from "../../models/providers/hasura-cloud/hasura-cloud-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listHasuraCloudProjects } from "./hasura-cloud-connection-fns";

export class HasuraCloudConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<THasuraCloudConnection>(
      AppConnectionProvider.HasuraCloud,
      connectionId,
      actor
    );
    try {
      const projects = await listHasuraCloudProjects(appConnection);

      return projects;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Hasura Cloud");
      return [];
    }
  }
}
