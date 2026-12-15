import { AxiosRequestConfig, isAxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { TGatewayConnectionService } from "@app/domains/platform/gateway/ce/module";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger, sanitizeUrlForLog } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  PortainerConnectionMethod,
  PortainerStackType
} from "../../models/providers/portainer/portainer-connection-enums";
import {
  TPortainerConnection,
  TPortainerConnectionConfig,
  TPortainerEnvironment,
  TPortainerRequestConfig,
  TPortainerStack,
  TPortainerStackResponse
} from "../../models/providers/portainer/portainer-connection-types";
import { gatewayHttpRequest, resolveRequestGatewayId, TGatewayRequestDeps } from "../shared-gateway/gateway-request";

type TPortainerEnvironmentResponse = {
  Id: number;
  Name: string;
};

type TPortainerRequest = {
  method: "GET" | "POST" | "PUT";
  path: string;
  data?: unknown;
  params?: Record<string, string>;
  timeoutMs?: number;
};

export const PORTAINER_REQUEST_TIMEOUT_MS = 30_000;
const PORTAINER_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export const getPortainerInstanceUrl = (config: Pick<TPortainerConnectionConfig, "credentials">) =>
  removeTrailingSlash(config.credentials.instanceUrl);

export const getPortainerConnectionListItem = () => {
  return {
    name: "Portainer" as const,
    app: AppConnectionProvider.Portainer as const,
    methods: Object.values(PortainerConnectionMethod) as [PortainerConnectionMethod.ApiToken]
  };
};

// Portainer 2.45 moved the Git settings onto a Source referenced by WorkflowID; older releases only have GitConfig
export const isPortainerGitStack = (stack: Pick<TPortainerStackResponse, "WorkflowID" | "GitConfig">) =>
  Boolean(stack.WorkflowID) || Boolean(stack.GitConfig?.URL);

const toLoggableError = (error: unknown) => {
  if (isAxiosError(error)) {
    return {
      name: error.name,
      code: error.code,
      status: error.response?.status,
      message: error.message,
      url: error.config?.url ? sanitizeUrlForLog(error.config.url) : undefined,
      stack: error.stack
    };
  }

  if (error instanceof Error) return { name: error.name, message: error.message, stack: error.stack };

  return { message: String(error) };
};

export const getPortainerErrorMessage = (error: unknown, fallback: string) => {
  if (isAxiosError(error)) {
    const body = error.response?.data as { message?: string; details?: string } | undefined;
    const detail = [body?.message, body?.details].filter(Boolean).join(": ");

    if (error.response?.status === 401) return "Portainer rejected the API token";
    if (error.response?.status === 403) {
      return `the API token's user is not allowed to perform this action in Portainer${detail ? ` (${detail})` : ""}`;
    }
    if (detail) return detail;

    return error.message || fallback;
  }

  return error instanceof Error ? error.message : fallback;
};

export const portainerRequest = async <T>(
  config: TPortainerRequestConfig,
  { method, path, data, params, timeoutMs = PORTAINER_REQUEST_TIMEOUT_MS }: TPortainerRequest,
  { gatewayConnectionService, gatewayRoutingService }: TGatewayRequestDeps = {}
): Promise<T> => {
  const { credentials, gatewayId: directGatewayId, gatewayPoolId } = config;

  const gatewayId = await resolveRequestGatewayId(
    "Portainer",
    { gatewayId: directGatewayId, gatewayPoolId },
    { gatewayConnectionService, gatewayRoutingService }
  );

  const url = new URL(`${getPortainerInstanceUrl(config)}/api${path}`);
  const headers = {
    "X-API-Key": credentials.apiToken,
    Accept: "application/json",
    ...(data !== undefined && { "Content-Type": "application/json" })
  };

  const baseRequestConfig: AxiosRequestConfig = {
    method,
    params,
    ...(data !== undefined && { data }),
    timeout: timeoutMs,
    maxContentLength: PORTAINER_MAX_RESPONSE_BYTES,
    maxBodyLength: PORTAINER_MAX_RESPONSE_BYTES
  };

  return gatewayHttpRequest<T>(
    {
      providerName: "Portainer",
      gatewayId,
      url,
      config: { ...baseRequestConfig, headers }
    },
    gatewayConnectionService
  );
};

export const validatePortainerConnectionCredentials = async (
  config: TPortainerConnectionConfig,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">
) => {
  try {
    await portainerRequest(config, { method: "GET", path: "/users/me" }, { gatewayConnectionService });
  } catch (error) {
    if (isBadRequestError(error)) throw error;

    logger.error(toLoggableError(error), "Failed to validate Portainer connection credentials");
    throw new RuleViolationError({
      message: `Unable to validate Portainer connection: ${getPortainerErrorMessage(error, "verify the instance URL and API token")}`
    });
  }

  return config.credentials;
};

export const listPortainerEnvironments = async (
  appConnection: TPortainerConnection,
  deps: TGatewayRequestDeps = {}
): Promise<TPortainerEnvironment[]> => {
  try {
    // Returns the complete list when the optional start/limit query parameters are omitted
    const environments = await portainerRequest<TPortainerEnvironmentResponse[]>(
      appConnection,
      { method: "GET", path: "/endpoints" },
      deps
    );

    return environments.map((environment) => ({ id: environment.Id, name: environment.Name }));
  } catch (error) {
    if (isBadRequestError(error)) throw error;

    logger.error(toLoggableError(error), "Failed to list Portainer environments");
    throw new RuleViolationError({
      message: `Failed to list Portainer environments: ${getPortainerErrorMessage(error, "verify the instance URL and API token")}`
    });
  }
};

export const listPortainerStacks = async (
  appConnection: TPortainerConnection,
  deps: TGatewayRequestDeps = {}
): Promise<TPortainerStack[]> => {
  try {
    // The stack list endpoint is not paginated
    const stacks = await portainerRequest<TPortainerStackResponse[]>(
      appConnection,
      { method: "GET", path: "/stacks" },
      deps
    );

    return (
      stacks
        // Portainer ignores `env` when updating a Kubernetes stack, so syncing to one would silently do nothing
        .filter((stack) => stack.Type !== PortainerStackType.Kubernetes)
        .map((stack) => ({
          id: stack.Id,
          name: stack.Name,
          environmentId: stack.EndpointId,
          isGitBased: isPortainerGitStack(stack)
        }))
    );
  } catch (error) {
    if (isBadRequestError(error)) throw error;

    logger.error(toLoggableError(error), "Failed to list Portainer stacks");
    throw new RuleViolationError({
      message: `Failed to list Portainer stacks: ${getPortainerErrorMessage(error, "verify the instance URL and API token")}`
    });
  }
};
