import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDenoDeployConnection } from "../../models/providers/deno-deploy/deno-deploy-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { toLoggableAxiosError } from "../shared-http/errors";
import { DenoDeployClient } from "./client";
import { toDenoDeployProviderError } from "./errors";

export class DenoDeployLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listApps(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDenoDeployConnection>(
      AppConnectionProvider.DenoDeploy,
      connectionId,
      actor
    );

    try {
      return await new DenoDeployClient(appConnection).listApps();
    } catch (error) {
      logger.error(toLoggableAxiosError(error), "Failed to list Deno Deploy apps");
      throw toDenoDeployProviderError(error, "list Deno Deploy apps");
    }
  }
}
