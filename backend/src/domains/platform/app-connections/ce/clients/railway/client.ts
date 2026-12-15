import { AxiosError, AxiosResponse } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { createRequestClient } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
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

export const railwayConnectionOption = () => {
  return {
    name: "Railway" as const,
    app: AppConnectionProvider.Railway as const,
    methods: Object.values(RailwayConnectionMethod)
  };
};

function railwayAuthHeaders(method: RailwayConnectionMethod, token: string): Record<string, string> {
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

function railwayRatelimiter(headers: AxiosResponse["headers"]): {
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

// One Axios instance serves every Railway connection; the per-connection token goes in each request's headers
const railwayRequestClient = createRequestClient({
  method: "POST",
  baseURL: IntegrationUrls.RAILWAY_API_URL,
  timeout: 1000 * 60, // 60 seconds timeout
  headers: {
    "Content-Type": "application/json"
  }
});

/** Talks to the Railway GraphQL API with one connection's account, team or project token. */
export class RailwayClient {
  constructor(private readonly connection: RailwaySendReqOptions) {}

  async validateCredentials() {
    const { credentials } = this.connection;

    try {
      await this.healthcheck();
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }

      throw new RuleViolationError({
        message: "Unable to validate connection - verify credentials"
      });
    }

    return credentials;
  }

  async listProjects() {
    try {
      return await this.fetchProjects();
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to list projects: ${error.message || "Unknown error"}`
        });
      }

      if (isBadRequestError(error)) {
        throw error;
      }

      throw new RuleViolationError({
        message: "Unable to list projects",
        cause: error
      });
    }
  }

  private async send<T extends TRailwayResponse>(
    query: string,
    variables: Record<string, unknown> = {},
    retryAttempt: number = 0
  ): Promise<T["data"] | undefined> {
    const body = {
      query,
      variables
    };

    const response = await railwayRequestClient.request<T>({
      data: body,
      headers: railwayAuthHeaders(this.connection.method, this.connection.credentials.apiToken)
    });

    const { errors } = response.data;

    if (Array.isArray(errors) && errors.length > 0) {
      throw new AxiosError(errors[0].message);
    }

    const limiter = railwayRatelimiter(response.headers);

    if (limiter.isRatelimited && retryAttempt <= limiter.maxAttempts) {
      await limiter.wait();
      return this.send(query, variables, retryAttempt + 1);
    }

    return response.data.data;
  }

  private healthcheck() {
    switch (this.connection.method) {
      case RailwayConnectionMethod.AccountToken:
        return this.send(`{ me { id } }`);
      case RailwayConnectionMethod.ProjectToken:
        return this.send(`{ projectToken { projectId environmentId project { id } } }`);
      case RailwayConnectionMethod.TeamToken:
        return this.send(`{ projects { edges { node { id name team { id } } } } }`);
      default:
        throw new Error(`Unsupported Railway connection method`);
    }
  }

  async getDeployments(variables: { input: { serviceId: string; environmentId: string }; first?: number }) {
    return this.send<TRailwayResponse<{ deployments: { edges: { node: { id: string; status: string } }[] } }>>(
      `query deployments($input: DeploymentListInput!, $first: Int) { deployments(first: $first, input: $input) { edges { node { id status } } } }`,
      variables
    );
  }

  async redeployDeployment(variables: { input: { deploymentId: string } }) {
    return this.send<TRailwayResponse<{ deploymentRedeploy: { id: string } }>>(
      `mutation deploymentRedeploy($deploymentId: String!) { deploymentRedeploy(id: $deploymentId) { id } }`,
      { deploymentId: variables.input.deploymentId }
    );
  }

  async getSubscriptionType(projectId: string) {
    const res = await this.send(`query project($projectId: String!) { project(id: $projectId) { subscriptionType }}`, {
      projectId
    });

    const data = await RailwayGetSubscriptionTypeSchema.parseAsync(res);

    return data.project.subscriptionType;
  }

  private async fetchProjects(): Promise<RailwayProject[]> {
    switch (this.connection.method) {
      case RailwayConnectionMethod.TeamToken: {
        const res = await this.send(
          `{ projects { edges { node { id, name, services{ edges{ node { id, name } } } environments { edges { node { name, id } } } } } } }`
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
        const workspacesResponse = await this.send(`{ me { workspaces { id name } } }`);

        const workspaces = await RailwayAccountWorkspaceListSchema.parseAsync(workspacesResponse);

        const projectPerWorkspace = await Promise.all(
          workspaces.me.workspaces.map(async (w) => {
            const projectsResponse = await this.send(
              `query workspace($workspaceId: String!) { workspace(workspaceId: $workspaceId) { projects { edges { node { id, name, services { edges { node { id, name } } } environments { edges { node { name, id } } } } } } } }`,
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
          `query { projectToken { project { id, name, services { edges { node { name, id } } } environments { edges { node { name, id } } } } } }`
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

  async getVariables(variables: { projectId: string; environmentId: string; serviceId?: string }) {
    const res = await this.send<TRailwayResponse<{ variables: Record<string, string | null> }>>(
      `query variables($projectId: String!, $environmentId: String!, $serviceId: String, $unrendered: Boolean) { variables( projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId, unrendered: $unrendered ) }`,
      { ...variables, unrendered: true }
    );

    if (!res?.variables) {
      throw new RuleViolationError({
        message: "Failed to get railway variables - empty response"
      });
    }

    return res.variables;
  }

  async deleteVariable(variables: {
    input: { projectId: string; environmentId: string; name: string; serviceId?: string };
  }) {
    await this.send<TRailwayResponse<{ variables: Record<string, string> }>>(
      `mutation variableDelete($input: VariableDeleteInput!) { variableDelete(input: $input) }`,
      variables
    );
  }

  async upsertCollection(variables: {
    input: {
      projectId: string;
      environmentId: string;
      variables: Record<string, string>;
      skipDeploys?: boolean;
      serviceId?: string;
      replace?: boolean;
    };
  }) {
    return this.send<TRailwayResponse<boolean>>(
      `mutation variableCollectionUpsert($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }`,
      variables
    );
  }

  async upsertVariable(variables: {
    input: { projectId: string; environmentId: string; name: string; value: string; serviceId?: string };
  }) {
    await this.send<TRailwayResponse<{ variables: Record<string, string> }>>(
      `mutation variableUpsert($input: VariableUpsertInput!) { variableUpsert(input: $input) }`,
      variables
    );
  }
}
