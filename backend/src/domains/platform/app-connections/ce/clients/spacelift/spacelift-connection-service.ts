import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TSpaceliftConnection } from "../../models/providers/spacelift/spacelift-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listSpaceliftContexts as getSpaceliftContexts } from "./spacelift-connection-fns";

export class SpaceliftConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listContexts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TSpaceliftConnection>(
      AppConnectionProvider.Spacelift,
      connectionId,
      actor
    );
    try {
      const contexts = await getSpaceliftContexts(appConnection);
      return contexts;
    } catch (error) {
      logger.error(error, "Failed to list Spacelift contexts");
      return [];
    }
  }
}
