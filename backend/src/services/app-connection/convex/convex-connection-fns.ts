/* eslint-disable no-await-in-loop */
import { isAxiosError } from "axios";

import { BadRequestError, UnauthorizedError } from "@app/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { DiscriminativePick } from "@app/lib/types";
import { safeRequest } from "@app/lib/validator";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";

import { ConvexConnectionMethod } from "./convex-connection-enums";
import {
  TConvexAccessTokenCredentials,
  TConvexAdminKeyCredentials,
  TConvexApiDeployment,
  TConvexConnection,
  TConvexConnectionConfig,
  TConvexDeployment
} from "./convex-connection-types";

export const CONVEX_API_BASE_URL = "https://api.convex.dev";

const CONVEX_DEPLOYMENT_PAGE_SIZE = 100;
const CONVEX_DEPLOYMENT_MAX_PAGES = 50;

export const getConvexConnectionListItem = () => {
  return {
    name: "Convex" as const,
    app: AppConnection.Convex as const,
    methods: Object.values(ConvexConnectionMethod) as [
      ConvexConnectionMethod.PersonalAccessToken,
      ConvexConnectionMethod.AdminKey
    ]
  };
};

const getConvexApiBaseUrl = ({ instanceUrl }: TConvexAccessTokenCredentials) =>
  removeTrailingSlash(instanceUrl || CONVEX_API_BASE_URL);

const getConvexApiHeaders = (accessToken: string) => ({
  Authorization: `Bearer ${accessToken}`,
  Accept: "application/json"
});

// A deployment's own API takes an access token, an admin key or a deploy key under its own scheme
export const getConvexDeploymentHeaders = (token: string) => ({
  Authorization: `Convex ${token}`,
  Accept: "application/json"
});

// Used when Convex answers an auth failure without a message of its own
const CONVEX_AUTH_ERROR_MESSAGES: Record<number, string> = {
  401: "Convex rejected the access token (401). Check that the token is valid and has not been revoked or expired.",
  403: "The access token cannot access this Convex team or deployment (403). Check that the token's owner is a member with access to it."
};

export const getConvexErrorMessage = (error: unknown) => {
  if (isAxiosError<{ message?: unknown }>(error)) {
    const message = error.response?.data?.message;
    if (typeof message === "string" && message) return message;

    const status = error.response?.status;
    return (status && CONVEX_AUTH_ERROR_MESSAGES[status]) || error.message;
  }

  return error instanceof Error ? error.message : "Unknown error";
};

// Convex starts every admin and deploy key with the deployment it belongs to: "<name>|…", where a Convex Cloud deploy
// key's name also carries its type ("prod:<name>|…") and a self-hosted admin key's carries none
export const getConvexAdminKeyDeployment = (adminKey: string): TConvexDeployment | undefined => {
  const separatorIndex = adminKey.indexOf("|");
  if (separatorIndex < 1) return undefined;

  const prefix = adminKey.slice(0, separatorIndex);
  const typeSeparatorIndex = prefix.indexOf(":");
  if (typeSeparatorIndex === -1) return { name: prefix, type: "self-hosted" };

  const name = prefix.slice(typeSeparatorIndex + 1);
  return name ? { name, type: prefix.slice(0, typeSeparatorIndex) } : undefined;
};

export const getConvexAdminKeyDeploymentApiUrl = ({ deploymentUrl }: TConvexAdminKeyCredentials) =>
  `${removeTrailingSlash(deploymentUrl)}/api/v1`;

const validateConvexAdminKeyCredentials = async (credentials: TConvexAdminKeyCredentials) => {
  if (!getConvexAdminKeyDeployment(credentials.adminKey)) {
    throw new BadRequestError({
      message:
        "The admin key must start with the name of the deployment it belongs to, followed by '|'. Paste the whole key, as generate_admin_key.sh prints it."
    });
  }

  try {
    await safeRequest.get(`${getConvexAdminKeyDeploymentApiUrl(credentials)}/list_environment_variables`, {
      headers: getConvexDeploymentHeaders(credentials.adminKey),
      validateStatus: (status) => status === 200
    });
  } catch (e) {
    if (e instanceof BadRequestError) throw e;
    const error = getConvexErrorMessage(e);
    logger.error({ error }, "failed to connect to a Convex deployment with an admin key");
    throw new UnauthorizedError({
      message: `Unable to validate connection: verify that the deployment URL is the backend's URL (the CLI's CONVEX_SELF_HOSTED_URL) and that the admin key belongs to that deployment. Convex answered: ${error}`
    });
  }

  return credentials;
};

export const validateConvexConnectionCredentials = async (config: TConvexConnectionConfig) => {
  if (config.method === ConvexConnectionMethod.AdminKey) return validateConvexAdminKeyCredentials(config.credentials);

  const { accessToken } = config.credentials;

  try {
    await safeRequest.get(`${getConvexApiBaseUrl(config.credentials)}/v1/list_personal_access_tokens`, {
      headers: getConvexApiHeaders(accessToken),
      validateStatus: (status) => status === 200
    });
  } catch (e) {
    if (e instanceof BadRequestError) throw e;
    logger.error({ error: getConvexErrorMessage(e) }, "failed to connect");
    throw new UnauthorizedError({
      message: "Unable to validate connection: verify that your access token and instance URL are correct"
    });
  }

  return config.credentials;
};

// Convex documents no endpoint that lists a personal access token's teams (token_details only answers
// OAuth team tokens), so this reads the one its dashboard uses
const listConvexTeamIds = async (baseUrl: string, headers: Record<string, string>) => {
  const { data } = await safeRequest.get<{ id: number }[]>(`${baseUrl}/api/dashboard/teams`, { headers });

  return data.map((team) => team.id);
};

const listConvexTeamDeployments = async (baseUrl: string, headers: Record<string, string>, teamId: number) => {
  const deployments: TConvexApiDeployment[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < CONVEX_DEPLOYMENT_MAX_PAGES; page += 1) {
    const { data } = await safeRequest.get<{
      items: TConvexApiDeployment[];
      pagination: { hasMore: boolean; nextCursor?: string | null };
    }>(`${baseUrl}/v1/teams/${teamId}/list_deployments`, {
      headers,
      params: { limit: CONVEX_DEPLOYMENT_PAGE_SIZE, cursor }
    });

    deployments.push(...data.items);

    if (!data.pagination.hasMore || !data.pagination.nextCursor) return deployments;
    cursor = data.pagination.nextCursor;
  }

  throw new Error(
    `Convex returned more than ${CONVEX_DEPLOYMENT_MAX_PAGES * CONVEX_DEPLOYMENT_PAGE_SIZE} deployments for one team, which exceeds the listing cap.`
  );
};

export const listConvexDeployments = async (
  connection: DiscriminativePick<TConvexConnection, "method" | "credentials">
): Promise<TConvexDeployment[]> => {
  // An admin key reaches exactly one deployment, whose URL is in the connection
  if (connection.method === ConvexConnectionMethod.AdminKey) {
    const deployment = getConvexAdminKeyDeployment(connection.credentials.adminKey);
    return deployment ? [deployment] : [];
  }

  const { credentials } = connection;
  const baseUrl = getConvexApiBaseUrl(credentials);
  const headers = getConvexApiHeaders(credentials.accessToken);

  const teamIds = await listConvexTeamIds(baseUrl, headers);
  const results = await Promise.allSettled(
    teamIds.map((teamId) => listConvexTeamDeployments(baseUrl, headers, teamId))
  );

  // One team the token cannot read should not hide the others; only fail when every team does
  const teamDeployments: TConvexApiDeployment[][] = [];
  let firstFailure: unknown;
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      teamDeployments.push(result.value);
      return;
    }
    firstFailure ??= result.reason;
    logger.warn(
      { error: getConvexErrorMessage(result.reason) },
      `Failed to list Convex deployments for team [teamId=${teamIds[index]}]`
    );
  });

  if (teamIds.length && !teamDeployments.length) throw firstFailure;

  // Local deployments run on a developer's machine and have no URL Infisical could reach
  return teamDeployments
    .flat()
    .filter((deployment) => deployment.deploymentUrl)
    .map(({ name, deploymentType }) => ({ name, type: deploymentType }));
};

// The URL comes from Convex, answering for the connection's own token, so a sync can never send that token to a
// host chosen in its configuration
export const getConvexDeploymentUrl = async (
  { credentials }: { credentials: TConvexAccessTokenCredentials },
  deploymentName: string
) => {
  const { data } = await safeRequest.get<TConvexApiDeployment>(
    `${getConvexApiBaseUrl(credentials)}/v1/deployments/${encodeURIComponent(deploymentName)}`,
    { headers: getConvexApiHeaders(credentials.accessToken) }
  );

  if (!data.deploymentUrl) {
    throw new BadRequestError({
      message: `Convex deployment '${deploymentName}' is not a cloud deployment, so Infisical cannot reach it. Choose a cloud deployment.`
    });
  }

  return removeTrailingSlash(data.deploymentUrl);
};
