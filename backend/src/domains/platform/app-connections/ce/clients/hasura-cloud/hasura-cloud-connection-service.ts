import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { THasuraCloudConnection } from "../../models/providers/hasura-cloud/hasura-cloud-connection-types";
import { listHasuraCloudProjects } from "./hasura-cloud-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<THasuraCloudConnection>;

export class HasuraCloudConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.HasuraCloud, connectionId, actor);
    try {
      const projects = await listHasuraCloudProjects(appConnection);

      return projects;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Hasura Cloud");
      return [];
    }
  }
}
