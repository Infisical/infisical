import { AxiosError, AxiosInstance, AxiosResponse } from "axios";

/* eslint-disable class-methods-use-this */
import { RuleViolationError } from "@app/domains/lib/errors";
import { createRequestClient } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { RailwayConnectionMethod } from "../../models/providers/railway/railway-connection-constants";
import {
  RailwayAccountWorkspaceListSchema,
  RailwayGetProjectsByProjectTokenSchema,
  RailwayGetSubscriptionTypeSchema,
  RailwayProjectsListSchema,
  RailwayWorkspaceProjectsListSchema
} from "../../models/providers/railway/railway-connection-schemas";
import {
  RailwayProject,
  TRailwayConnectionConfig,
  TRailwayResponse
} from "../../models/providers/railway/railway-connection-types";

type RailwaySendReqOptions = Pick<TRailwayConnectionConfig, "credentials" | "method">;

export function getRailwayAuthHeaders(method: RailwayConnectionMethod, token: string): Record<string, string> {
  switch (method) {
    case RailwayConnectionMethod.AccountToken:
    case RailwayConnectionMethod.TeamToken:
      return {
        Authorization: token
      };
    case RailwayConnectionMethod.ProjectToken:
      return {
        "Project-Access-Token": token
      };
    default:
      throw new Error(`Unsupported Railway connection method`);
  }
}

export function getRailwayRatelimiter(headers: AxiosResponse["headers"]): {
  isRatelimited: boolean;
  maxAttempts: number;
  wait: () => Promise<void>;
} {
  const retryAfter: number | undefined = headers["Retry-After"] as number | undefined;
  const requestsLeft = parseInt(headers["X-RateLimit-Remaining"] as string, 10);
  const limitResetAt = headers["X-RateLimit-Reset"] as string;

  const now = +new Date();
  const nextReset = +new Date(limitResetAt);

  const remaining = Math.max(0, nextReset - now);

  const wait = () => {
    return new Promise<void>((res) => {
      setTimeout(res, remaining);
    });
  };

  return {
    isRatelimited: Boolean(retryAfter || requestsLeft === 0),
    wait,
    maxAttempts: 3
  };
}

class RailwayPublicClient {
  private client: AxiosInstance;

  constructor() {
    this.client = createRequestClient({
      method: "POST",
      baseURL: IntegrationUrls.RAILWAY_API_URL,
      timeout: 1000 * 60, // 60 seconds timeout
      headers: {
        "Content-Type": "application/json"
      }
    });
  }

  async send<T extends TRailwayResponse>(
    query: string,
    options: RailwaySendReqOptions,
    variables: Record<string, unknown> = {},
    retryAttempt: number = 0
  ): Promise<T["data"] | undefined> {
    const body = {
      query,
      variables
    };

    const response = await this.client.request<T>({
      data: body,
      headers: getRailwayAuthHeaders(options.method, options.credentials.apiToken)
    });

    const { errors } = response.data;

    if (Array.isArray(errors) && errors.length > 0) {
      throw new AxiosError(errors[0].message);
    }

    const limiter = getRailwayRatelimiter(response.headers);

    if (limiter.isRatelimited && retryAttempt <= limiter.maxAttempts) {
      await limiter.wait();
      return this.send(query, options, variables, retryAttempt + 1);
    }

    return response.data.data;
  }

  healthcheck(config: RailwaySendReqOptions) {
    switch (config.method) {
      case RailwayConnectionMethod.AccountToken:
        return this.send(`{ me { id } }`, config);
      case RailwayConnectionMethod.ProjectToken:
        return this.send(`{ projectToken { projectId environmentId project { id } } }`, config);
      case RailwayConnectionMethod.TeamToken:
        return this.send(`{ projects { edges { node { id name team { id } } } } }`, config);
      default:
        throw new Error(`Unsupported Railway connection method`);
    }
  }

  async getDeployments(
    config: RailwaySendReqOptions,
    variables: { input: { serviceId: string; environmentId: string }; first?: number }
  ) {
    return this.send<TRailwayResponse<{ deployments: { edges: { node: { id: string; status: string } }[] } }>>(
      `query deployments($input: DeploymentListInput!, $first: Int) { deployments(first: $first, input: $input) { edges { node { id status } } } }`,
      config,
      variables
    );
  }

  async redeployDeployment(config: RailwaySendReqOptions, variables: { input: { deploymentId: string } }) {
    return this.send<TRailwayResponse<{ deploymentRedeploy: { id: string } }>>(
      `mutation deploymentRedeploy($deploymentId: String!) { deploymentRedeploy(id: $deploymentId) { id } }`,
      config,
      { deploymentId: variables.input.deploymentId }
    );
  }

  async getSubscriptionType(config: RailwaySendReqOptions & { projectId: string }) {
    const res = await this.send(
      `query project($projectId: String!) { project(id: $projectId) { subscriptionType }}`,
      config,
      {
        projectId: config.projectId
      }
    );

    const data = await RailwayGetSubscriptionTypeSchema.parseAsync(res);

    return data.project.subscriptionType;
  }

  async listProjects(config: RailwaySendReqOptions): Promise<RailwayProject[]> {
    switch (config.method) {
      case RailwayConnectionMethod.TeamToken: {
        const res = await this.send(
          `{ projects { edges { node { id, name, services{ edges{ node { id, name } } } environments { edges { node { name, id } } } } } } }`,
          config
        );

        const data = await RailwayProjectsListSchema.parseAsync(res);

        return data.projects.edges.map((p) => ({
          id: p.node.id,
          name: p.node.name,
          environments: p.node.environments.edges.map((e) => e.node),
          services: p.node.services.edges.map((s) => s.node)
        }));
      }

      case RailwayConnectionMethod.AccountToken: {
        const workspacesResponse = await this.send(`{ me { workspaces { id name } } }`, config);

        const workspaces = await RailwayAccountWorkspaceListSchema.parseAsync(workspacesResponse);

        const projectPerWorkspace = await Promise.all(
          workspaces.me.workspaces.map(async (w) => {
            const projectsResponse = await this.send(
              `query workspace($workspaceId: String!) { workspace(workspaceId: $workspaceId) { projects { edges { node { id, name, services { edges { node { id, name } } } environments { edges { node { name, id } } } } } } } }`,
              config,
              { workspaceId: w.id }
            );

            const projectsData = await RailwayWorkspaceProjectsListSchema.parseAsync(projectsResponse);
            return projectsData.workspace.projects.edges.map((p) => ({
              id: p.node.id,
              name: p.node.name,
              environments: p.node.environments.edges.map((e) => e.node),
              services: p.node.services.edges.map((s) => s.node)
            }));
          })
        );

        return projectPerWorkspace.flat();
      }

      case RailwayConnectionMethod.ProjectToken: {
        const res = await this.send(
          `query { projectToken { project { id, name, services { edges { node { name, id } } } environments { edges { node { name, id } } } } } }`,
          config
        );

        const data = await RailwayGetProjectsByProjectTokenSchema.parseAsync(res);

        const p = data.projectToken.project;

        return [
          {
            id: p.id,
            name: p.name,
            environments: p.environments.edges.map((e) => e.node),
            services: p.services.edges.map((s) => s.node)
          }
        ];
      }

      default:
        throw new Error(`Unsupported Railway connection method`);
    }
  }

  async getVariables(
    config: RailwaySendReqOptions,
    variables: { projectId: string; environmentId: string; serviceId?: string }
  ) {
    const res = await this.send<TRailwayResponse<{ variables: Record<string, string | null> }>>(
      `query variables($projectId: String!, $environmentId: String!, $serviceId: String, $unrendered: Boolean) { variables( projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId, unrendered: $unrendered ) }`,
      config,
      { ...variables, unrendered: true }
    );

    if (!res?.variables) {
      throw new RuleViolationError({
        message: "Failed to get railway variables - empty response"
      });
    }

    return res.variables;
  }

  async deleteVariable(
    config: RailwaySendReqOptions,
    variables: {
      input: { projectId: string; environmentId: string; name: string; serviceId?: string };
    }
  ) {
    await this.send<TRailwayResponse<{ variables: Record<string, string> }>>(
      `mutation variableDelete($input: VariableDeleteInput!) { variableDelete(input: $input) }`,
      config,
      variables
    );
  }

  async upsertCollection(
    config: RailwaySendReqOptions,
    variables: {
      input: {
        projectId: string;
        environmentId: string;
        variables: Record<string, string>;
        skipDeploys?: boolean;
        serviceId?: string;
        replace?: boolean;
      };
    }
  ) {
    return this.send<TRailwayResponse<boolean>>(
      `mutation variableCollectionUpsert($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }`,
      config,
      variables
    );
  }

  async upsertVariable(
    config: RailwaySendReqOptions,
    variables: { input: { projectId: string; environmentId: string; name: string; value: string; serviceId?: string } }
  ) {
    await this.send<TRailwayResponse<{ variables: Record<string, string> }>>(
      `mutation variableUpsert($input: VariableUpsertInput!) { variableUpsert(input: $input) }`,
      config,
      variables
    );
  }
}

export const RailwayPublicAPI = new RailwayPublicClient();
