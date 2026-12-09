import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnection } from "../app-connection-enums";
import { listFlooApps } from "./floo-connection-fns";
import { TFlooConnection } from "./floo-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TFlooConnection>;

export const flooConnectionService = (getAppConnection: TGetAppConnectionFunc) => {
  const listApps = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.Floo, connectionId, actor);

    try {
      const apps = await listFlooApps(appConnection);
      return apps;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Floo");
      return [];
    }
  };

  return {
    listApps
  };
};
