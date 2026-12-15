import { AxiosRequestConfig, isAxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger, sanitizeUrlForLog } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  PortainerConnectionMethod,
  PortainerStackType
} from "../../models/providers/portainer/portainer-connection-enums";
import {
  TPortainerEnvironment,
  TPortainerRequestConfig,
  TPortainerStack,
  TPortainerStackResponse
} from "../../models/providers/portainer/portainer-connection-types";
import { gatewayHttpRequest, resolveRequestGatewayId, TGatewayRequestDeps } from "../shared-gateway/gateway-request";
import { portainerErrorMessage } from "./errors";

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

export const portainerConnectionOption = () => ({
  name: "Portainer" as const,
  app: AppConnectionProvider.Portainer as const,
  methods: Object.values(PortainerConnectionMethod) as [PortainerConnectionMethod.ApiToken]
});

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

/** Talks to a Portainer server with one connection's API token, directly or through its gateway. */
export class PortainerClient {
  constructor(
    private readonly connection: TPortainerRequestConfig,
    private readonly deps: TGatewayRequestDeps = {}
  ) {}

  resolveInstanceUrl() {
    return removeTrailingSlash(this.connection.credentials.instanceUrl);
  }

  async request<T>({
    method,
    path,
    data,
    params,
    timeoutMs = PORTAINER_REQUEST_TIMEOUT_MS
  }: TPortainerRequest): Promise<T> {
    const { credentials, gatewayId: directGatewayId, gatewayPoolId } = this.connection;
    const { gatewayConnectionService, gatewayRoutingService } = this.deps;

    const gatewayId = await resolveRequestGatewayId(
      "Portainer",
      { gatewayId: directGatewayId, gatewayPoolId },
      { gatewayConnectionService, gatewayRoutingService }
    );

    const url = new URL(`${this.resolveInstanceUrl()}/api${path}`);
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
  }

  async validateCredentials() {
    try {
      await this.request({ method: "GET", path: "/users/me" });
    } catch (error) {
      if (isBadRequestError(error)) throw error;

      logger.error(toLoggableError(error), "Failed to validate Portainer connection credentials");
      throw new RuleViolationError({
        message: `Unable to validate Portainer connection: ${portainerErrorMessage(error, "verify the instance URL and API token")}`
      });
    }

    return this.connection.credentials;
  }

  async listEnvironments(): Promise<TPortainerEnvironment[]> {
    try {
      // Returns the complete list when the optional start/limit query parameters are omitted
      const environments = await this.request<TPortainerEnvironmentResponse[]>({ method: "GET", path: "/endpoints" });

      return environments.map((environment) => ({ id: environment.Id, name: environment.Name }));
    } catch (error) {
      if (isBadRequestError(error)) throw error;

      logger.error(toLoggableError(error), "Failed to list Portainer environments");
      throw new RuleViolationError({
        message: `Failed to list Portainer environments: ${portainerErrorMessage(error, "verify the instance URL and API token")}`
      });
    }
  }

  async listStacks(): Promise<TPortainerStack[]> {
    try {
      // The stack list endpoint is not paginated
      const stacks = await this.request<TPortainerStackResponse[]>({ method: "GET", path: "/stacks" });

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
        message: `Failed to list Portainer stacks: ${portainerErrorMessage(error, "verify the instance URL and API token")}`
      });
    }
  }
}
