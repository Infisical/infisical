import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { THumanitecConnection } from "../../models/providers/humanitec/humanitec-connection-types";
import { listHumanitecOrganizations as getHumanitecOrganizations } from "./humanitec-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<THumanitecConnection>;

export class HumanitecConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Humanitec, connectionId, actor);
    try {
      const organizations = await getHumanitecOrganizations(appConnection);
      return organizations;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Humanitec");
      return [];
    }
  }
}
