import { BadRequestError } from "@app/lib/errors";
import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnection } from "../app-connection-enums";
import { listProjects as getVercelProjects } from "./vercel-connection-fns";
import { TVercelConnection } from "./vercel-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TVercelConnection>;

export const vercelConnectionService = (getAppConnection: TGetAppConnectionFunc) => {
  const listProjects = async (connectionId: string, actor: TActorContext, projectSearch?: string) => {
    const appConnection = await getAppConnection(AppConnection.Vercel, connectionId, actor);
    try {
      const projects = await getVercelProjects(appConnection, projectSearch);
      return projects;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Vercel");
      if (error instanceof BadRequestError) throw error;
      throw new BadRequestError({
        error,
        message: "Could not load Vercel projects. Try again later."
      });
    }
  };

  return {
    listProjects
  };
};
