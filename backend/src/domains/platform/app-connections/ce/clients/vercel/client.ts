import { AxiosError } from "axios";

/* eslint-disable no-await-in-loop */
import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { TVercelBranches } from "@app/services/integration-auth/integration-auth-types";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { VercelConnectionMethod } from "../../models/providers/vercel/vercel-connection-enums";
import {
  TVercelConnectionConfig,
  VercelApp,
  VercelEnvironment,
  VercelOrgWithApps,
  VercelTeam,
  VercelUserResponse
} from "../../models/providers/vercel/vercel-connection-types";

export const vercelConnectionOption = () => {
  return {
    name: "Vercel" as const,
    app: AppConnectionProvider.Vercel as const,
    methods: Object.values(VercelConnectionMethod) as [VercelConnectionMethod.ApiToken]
  };
};

interface ApiResponse<T> {
  pagination?: {
    count: number;
    next: number;
  };
  data: T[];
  [key: string]: unknown;
}

export const getProjectEnvironmentVariables = (project: VercelApp): Record<string, string> => {
  const envVars: Record<string, string> = {};

  if (!project.envs) return envVars;

  project.envs.forEach((env) => {
    if (env.slug && env.type !== "gitBranch") {
      const { id, slug } = env;
      envVars[id] = slug;
    }
  });

  return envVars;
};

/** Talks to the Vercel API with one connection's API token. */
export class VercelClient {
  constructor(private readonly connection: Pick<TVercelConnectionConfig, "credentials">) {}

  private get apiToken() {
    return this.connection.credentials.apiToken;
  }

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection;

    try {
      await request.get(`${IntegrationUrls.VERCEL_API_URL}/v2/user`, {
        headers: {
          Authorization: `Bearer ${inputCredentials.apiToken}`
        }
      });
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          message: `Failed to validate credentials: ${
            error.response?.data ? JSON.stringify(error.response?.data) : error.message || "Unknown error"
          }`
        });
      }
      throw new RuleViolationError({
        message: `Unable to validate connection: ${(error as Error).message || "Verify credentials"}`
      });
    }

    return inputCredentials;
  }

  async listTeams(): Promise<VercelTeam[]> {
    const { apiToken } = this;

    const teams = await this.fetchAllPages<VercelTeam>({
      apiUrl: `${IntegrationUrls.VERCEL_API_URL}/v2/teams`,
      initialParams: {},
      dataPath: "teams"
    });

    const personalAccountResponse = await request.get<VercelUserResponse>(`${IntegrationUrls.VERCEL_API_URL}/v2/user`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Accept-Encoding": "application/json"
      }
    });

    if (personalAccountResponse?.data?.user) {
      const { user } = personalAccountResponse.data;
      teams.push({
        id: user.id,
        name: user.name || "Personal Account",
        slug: user.username || "personal"
      });
    }

    return teams;
  }

  async listProjects(projectSearch?: string): Promise<VercelOrgWithApps[]> {
    const orgs = await this.listTeams();

    const orgsWithApps: VercelOrgWithApps[] = [];

    const orgPromises = orgs.map(async (org) => {
      try {
        const projects = await this.fetchOrgProjects(org.id, projectSearch);

        const enhancedProjectsPromises = projects.map(async (project) => {
          try {
            const [environments, previewBranches] = await Promise.all([
              this.fetchProjectEnvironments(project.name, org.id),
              this.fetchPreviewBranches(project.id)
            ]);

            return {
              name: project.name,
              id: project.id,
              envs: environments,
              previewBranches
            };
          } catch (error) {
            return {
              name: project.name,
              id: project.id,
              envs: [],
              previewBranches: []
            };
          }
        });

        const enhancedProjects = await Promise.all(enhancedProjectsPromises);

        return {
          ...org,
          apps: enhancedProjects
        };
      } catch (error) {
        return null;
      }
    });

    const results = await Promise.all(orgPromises);

    results.forEach((result) => {
      if (result !== null) {
        orgsWithApps.push(result);
      }
    });

    return orgsWithApps;
  }

  private async fetchAllPages<T>({
    apiUrl,
    initialParams,
    dataPath,
    maxItems
  }: {
    apiUrl: string;
    initialParams?: Record<string, string | number>;
    dataPath?: string;
    maxItems?: number;
  }): Promise<T[]> {
    const allItems: T[] = [];
    let hasMoreItems = true;
    let params: Record<string, string | number> = { limit: 100, ...initialParams };

    while (hasMoreItems && (!maxItems || allItems.length < maxItems)) {
      try {
        const response = await request.get<ApiResponse<T>>(apiUrl, {
          params,
          headers: {
            Authorization: `Bearer ${this.apiToken}`,
            "Accept-Encoding": "application/json"
          }
        });

        if (!response?.data) {
          throw new ExternalSystemError({
            message: `Failed to fetch data from ${apiUrl}: Response was empty or malformed`
          });
        }

        let itemsData: T[];

        if (dataPath && dataPath in response.data) {
          itemsData = response.data[dataPath] as T[];
        } else {
          itemsData = response.data.data;
        }

        if (!Array.isArray(itemsData)) {
          throw new ExternalSystemError({
            message: `Failed to fetch data from ${apiUrl}: Expected array but got ${typeof itemsData}`
          });
        }

        allItems.push(...itemsData);

        if (response.data.pagination?.next) {
          params = { ...params, since: response.data.pagination.next };
        } else {
          hasMoreItems = false;
        }
      } catch (error) {
        if (error instanceof AxiosError) {
          throw new RuleViolationError({
            message: `Failed to fetch data from ${apiUrl}: ${error.message || "Unknown error"}`
          });
        }
        throw error;
      }
    }

    return allItems;
  }

  private async fetchOrgProjects(orgId: string, projectSearch?: string): Promise<VercelApp[]> {
    const params: Record<string, string | number> = {
      teamId: orgId,
      ...(projectSearch ? { search: projectSearch } : {}),
      limit: 10
    };
    return this.fetchAllPages<VercelApp>({
      apiUrl: `${IntegrationUrls.VERCEL_API_URL}/v10/projects`,
      initialParams: params,
      dataPath: "projects",
      maxItems: 10
    });
  }

  private async fetchProjectEnvironments(projectId: string, teamId: string): Promise<VercelEnvironment[]> {
    try {
      return await this.fetchAllPages<VercelEnvironment>({
        apiUrl: `${IntegrationUrls.VERCEL_API_URL}/v10/projects/${projectId}/custom-environments?teamId=${teamId}`,
        initialParams: {},
        dataPath: "environments"
      });
    } catch (error) {
      return [];
    }
  }

  private async fetchPreviewBranches(projectId: string): Promise<string[]> {
    try {
      const { data } = await request.get<TVercelBranches[]>(
        `${IntegrationUrls.VERCEL_API_URL}/v1/integrations/git-branches`,
        {
          params: {
            projectId
          },
          headers: {
            Authorization: `Bearer ${this.apiToken}`,
            "Accept-Encoding": "application/json"
          }
        }
      );
      return data.filter((b) => b.ref !== "main").map((b) => b.ref);
    } catch (error) {
      return [];
    }
  }
}
