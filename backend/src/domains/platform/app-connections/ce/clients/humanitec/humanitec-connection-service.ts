import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { THumanitecConnection } from "../../models/providers/humanitec/humanitec-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listHumanitecOrganizations as getHumanitecOrganizations } from "./humanitec-connection-fns";

export class HumanitecConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<THumanitecConnection>(
      AppConnectionProvider.Humanitec,
      connectionId,
      actor
    );
    try {
      const organizations = await getHumanitecOrganizations(appConnection);
      return organizations;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Humanitec");
      return [];
    }
  }
}
