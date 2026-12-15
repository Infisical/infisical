import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TTravisCIConnection } from "../../models/providers/travis-ci/travis-ci-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { TravisCIClient } from "./client";

/** What the Travis CI connection routes look up, as the actor. */
export class TravisCILookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listRepositories(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TTravisCIConnection>(
      AppConnectionProvider.TravisCI,
      connectionId,
      actor
    );
    try {
      return await new TravisCIClient(appConnection).listRepositories();
    } catch (error) {
      logger.error(error, "Failed to list Travis CI repositories");
      return [];
    }
  }

  async listBranches(connectionId: string, repositoryId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TTravisCIConnection>(
      AppConnectionProvider.TravisCI,
      connectionId,
      actor
    );
    try {
      return await new TravisCIClient(appConnection).listBranches(repositoryId);
    } catch (error) {
      logger.error(error, "Failed to list Travis CI branches");
      return [];
    }
  }
}
