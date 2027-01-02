import { isAxiosError } from "axios";

import { AppConnectionProvider, TVercelConnection } from "@app/domains/platform/app-connections/ce/module";
import { request } from "@app/lib/config/request";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { TPreSaveTransformDestinationConfigFn } from "../secret-sync-types";
import { VercelSyncScope } from "./vercel-sync-enums";

export const vercelPreSaveTransformDestinationConfig: TPreSaveTransformDestinationConfigFn = async (
  { destinationConfig, existingDestinationConfig, connectionId, existingConnectionId },
  { connectionAccessService }
) => {
  const config = destinationConfig ?? existingDestinationConfig;
  if (config?.scope !== VercelSyncScope.Team) return destinationConfig;
  if (typeof config.teamId !== "string" || !config.teamId) {
    throw new BadRequestError({ message: "A Vercel team ID is required for a Team sync." });
  }

  if (
    connectionId === existingConnectionId &&
    existingDestinationConfig?.scope === VercelSyncScope.Team &&
    config.teamId === existingDestinationConfig.teamId
  ) {
    return destinationConfig;
  }

  const summary = await connectionAccessService.findById(connectionId);
  const connection =
    summary?.app === AppConnectionProvider.Vercel
      ? await connectionAccessService.reveal<TVercelConnection>(connectionId)
      : null;
  if (!connection) {
    throw new NotFoundError({ message: `Could not find Vercel connection with ID '${connectionId}'.` });
  }

  const { apiToken } = connection.credentials;

  try {
    await request.get(`${IntegrationUrls.VERCEL_API_URL}/v1/env`, {
      params: { teamId: config.teamId },
      headers: { Authorization: `Bearer ${apiToken}` }
    });
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 401) {
      throw new BadRequestError({
        message: "Vercel rejected the API token. Update the connection with a valid token and try again."
      });
    }
    if (isAxiosError(error) && (error.response?.status === 403 || error.response?.status === 404)) {
      throw new BadRequestError({
        message: `The Vercel API token cannot access shared environment variables for team '${config.teamId}'. Use Project scope for a project-scoped token, or use a token with access to this team's shared environment variables.`
      });
    }
    throw new BadRequestError({
      error,
      message: "Could not verify access to Vercel shared environment variables. Try again later."
    });
  }

  return destinationConfig;
};
